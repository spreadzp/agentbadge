/**
 * SLICE-237-5: commitment anchor outbox — PENDING → ANCHORED /
 * FAILED_FINAL. Real rail (dogfood artifact) + deterministic scheduler
 * (the eaas-anchor convention — timers queued, flush() runs them).
 * The send seam is injected; "confirmation" is what the seam resolves
 * (prod mkEoaSend resolves only after a successful receipt — AC-4).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { MEMO_CONTRACT } from "@agentbadge/circle-payments";
import { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import type { ActorIdentityRow } from "../../src/server/lib/process/resolver/types";
import { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import { buildCandidate } from "../../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../../src/server/lib/process/commitment/digests";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import {
  commitmentAnchorHealth,
  createMemoryCommitmentAnchorStore,
  type CommitmentAnchorRecord,
} from "../../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../../src/server/lib/process/commitment/anchor-outbox";

const CHAIN = 1874;
const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";
const SELF = "0x5555555555555555555555555555555555555555" as const;
const TX = "0xcafecafecafecafecafecafecafecafecafecafecafecafecafecafecafecafe" as Hex;
const TEST_KEY = `0x${"11".repeat(32)}`;
const POLICY_DEF = {
  policyId: "delivery-accept",
  version: "1",
  requiredEvidenceTypes: ["gps", "temperature", "signature"],
  allowedTransitions: ["supply-chain.paid>supply-chain.verified"],
};
const POLICY_DEF_HASH = portableDigest(
  DIGEST_DOMAIN_SEPARATORS.POLICY,
  POLICY_DEF,
).value;

const DIR = `${import.meta.dirname}/fixtures/dogfood`;
const events = JSON.parse(
  readFileSync(`${DIR}/events.json`, "utf8"),
) as EconomicEventLike[];
const eventById = new Map(
  events.filter((e) => e.idempotencyKey).map((e) => [e.idempotencyKey!, e]),
);
// 237-10 (H-3): the accepting-verdict check re-projects what the ledger
// serves — the fixture verify ran UNDER a policy, so the SoT view
// carries policyRef (idempotencyKey unchanged → refs still resolve).
eventById.set(
  events.find((e) => e.kind === "verify" && e.seq === 6)!.idempotencyKey!,
  {
    ...events.find((e) => e.kind === "verify" && e.seq === 6)!,
    payload: {
      ...events.find((e) => e.kind === "verify" && e.seq === 6)!.payload,
      policyRef: POLICY,
    },
  },
);

const resolver = createActorResolver({
  actors: {
    getById: async (w) =>
      (new Map<string, ActorIdentityRow>(
        [ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" }]),
      )).get(w) ?? null,
  },
  erc8004: { get: async () => undefined, list: async () => [] },
  defaultChainId: CHAIN,
});
const registry = createAdapterRegistry([
  createSupplyChainAdapter({ resolver, chainId: CHAIN }),
]);
const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

async function dogfoodAccepted() {
  const handoff = events.find(
    (e) => e.source === "supply_chain" && e.kind === "handoff" && e.seq === 4,
  )!;
  const verify = events.find(
    (e) => e.source === "supply_chain" && e.kind === "verify" && e.seq === 6,
  )!;
  const built = buildCandidate(
    await registry.project({
      ...verify,
      payload: { ...verify.payload, policyRef: POLICY },
    }),
    {
      hopEventRefs: [refOf(await registry.project(handoff))],
      evidenceRefs: handoff.payload?.evidence,
    },
  );
  if (!built.ok) throw new Error("fixture candidate must build");
  const accepted = await verifyCandidate(built.candidate, {
    events: { get: async (ref) => eventById.get(ref.id) ?? null },
    verdicts: { project: (ev) => registry.project(ev) },
    resolver,
    policies: {
      get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
    },
    chainId: CHAIN,
  });
  if (accepted.verdict !== "ACCEPTED") throw new Error("must verify");
  return accepted;
}

async function dogfoodArtifact() {
  const created = await createCommitment(await dogfoodAccepted(), {
    signer: createCommitmentSigner(TEST_KEY, CHAIN),
    store: createMemoryCommitmentStore(),
  });
  if (!created.ok) throw new Error("must create");
  return created.artifact;
}

/** Deterministic scheduler — collects timers, flush() runs them FIFO. */
function sched() {
  const q: { fn: () => void; ms: number }[] = [];
  return {
    q,
    schedule: (fn: () => void, ms: number) => void q.push({ fn, ms }),
    async flush() {
      while (q.length) {
        const t = q.shift()!;
        t.fn();
        // 237-10: a real timer drains ALL pending microtasks before the
        // next callback — the in-flight .finally cleanup must settle or
        // the next scheduled attempt coalesces onto the finished send.
        await new Promise<void>((r) => setImmediate(r));
      }
    },
  };
}

describe("anchor outbox (SLICE-237-5)", () => {
  it("AC-1: createCommitment + anchors dep → PENDING record in the same call", async () => {
    const accepted = await dogfoodAccepted();
    const anchors = createMemoryCommitmentAnchorStore();
    const s = sched();
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts: { get: () => undefined },
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => ({ txHash: TX, blockNumber: 9n }),
      schedule: s.schedule,
    });
    // the "same transaction" boundary: the anchors seam fires inside
    // createCommitment right after the artifact put — the PENDING row
    // exists before any scheduled send runs.
    const r = await createCommitment(accepted, {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
      anchors: anchorer,
    });
    expect(r.ok).toBe(true);
    const rec = anchors.get(r.ok ? r.artifact.commitmentId.value : "");
    expect(rec).toBeDefined();
    expect(rec?.status).toBe("pending");
    expect(rec?.txHash).toBeUndefined();
    expect(rec?.attempts).toBe(0);
    // the send is scheduled, not yet run — PENDING is honest.
    expect(s.q).toHaveLength(1);
  });

  it("AC-2: confirmed tx → ANCHORED + txHash + blockNumber + onAnchored hook", async () => {
    const artifact = await dogfoodArtifact();
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact, storedAt: new Date().toISOString() });
    const s = sched();
    const onAnchored = vi.fn();
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => ({ txHash: TX, blockNumber: 42n }),
      schedule: s.schedule,
      onAnchored,
    });
    anchorer.enqueue(artifact);
    await s.flush();
    const rec = anchors.get(artifact.commitmentId.value)!;
    expect(rec.status).toBe("anchored");
    expect(rec.txHash).toBe(TX);
    expect(rec.blockNumber).toBe("42");
    expect(onAnchored).toHaveBeenCalledOnce();
    expect(onAnchored.mock.calls[0]![0].status).toBe("anchored");
  });

  it("AC-3: double enqueue → one record, one send (no duplicate anchor)", async () => {
    const artifact = await dogfoodArtifact();
    const anchors = createMemoryCommitmentAnchorStore();
    const s = sched();
    let calls = 0;
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts: { get: () => undefined },
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        calls++;
        return { txHash: TX, blockNumber: 7n };
      },
      schedule: s.schedule,
    });
    anchorer.enqueue(artifact);
    anchorer.enqueue(artifact); // first-write-wins no-op
    await s.flush();
    expect(calls).toBe(1);
    expect(anchors.list()).toHaveLength(1);
  });

  it("transient failures → exponential backoff → ANCHORED (no early anchored)", async () => {
    const artifact = await dogfoodArtifact();
    const anchors = createMemoryCommitmentAnchorStore();
    const s = sched();
    let calls = 0;
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts: { get: () => undefined },
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        calls++;
        if (calls <= 2) throw new Error("rpc down");
        return { txHash: TX, blockNumber: 7n };
      },
      retries: 8,
      backoffMs: 1,
      schedule: s.schedule,
    });
    const drain = () => new Promise((r) => setImmediate(r));
    anchorer.enqueue(artifact);
    // step through attempts — never anchored before the confirm lands
    s.q.shift()!.fn(); // attempt 1 → fails
    await drain();
    expect(anchors.get(artifact.commitmentId.value)!.status).toBe("pending");
    expect(anchors.get(artifact.commitmentId.value)!.attempts).toBe(1);
    // backoff was queued exponentially: base*2^0, then base*2^1
    expect(s.q.map((t) => t.ms)).toEqual([1]);
    s.q.shift()!.fn(); // attempt 2 → fails
    await drain();
    expect(s.q.map((t) => t.ms)).toEqual([2]);
    s.q.shift()!.fn(); // attempt 3 → confirmed
    await drain();
    expect(anchors.get(artifact.commitmentId.value)!.status).toBe("anchored");
    expect(calls).toBe(3);
  });

  it("AC-3: exhausted retries → FAILED_FINAL; resumePending does NOT reanimate; manual retry does", async () => {
    const artifact = await dogfoodArtifact();
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact, storedAt: new Date().toISOString() });
    const s = sched();
    let fail = true;
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        if (fail) throw new Error("rpc down");
        return { txHash: TX, blockNumber: 7n };
      },
      retries: 3,
      backoffMs: 1,
      schedule: s.schedule,
    });
    anchorer.enqueue(artifact);
    await s.flush();
    const dead = anchors.get(artifact.commitmentId.value)!;
    expect(dead.status).toBe("failed_final");
    expect(dead.attempts).toBe(3);
    expect(dead.lastError).toBe("send: rpc down");
    // failed_final is terminal — resume skips it (Q3 manual-only)
    anchorer.resumePending();
    expect(s.q).toHaveLength(0);
    // anchorHealth sees the terminal state
    expect(commitmentAnchorHealth(anchors)).toEqual({
      pending: 0,
      anchored: 0,
      failedFinal: 1,
      total: 1,
    });
    // manual retry (the script path) → one inline attempt → anchored
    fail = false;
    const res = await anchorer.retry(artifact.commitmentId.value);
    expect(res.ok).toBe(true);
    expect(res.status).toBe("anchored");
    expect(res.txHash).toBe(TX);
    expect(commitmentAnchorHealth(anchors).anchored).toBe(1);
  });

  it("AC-4: 'anchored' is unwriteable without txHash + blockNumber", async () => {
    const anchors = createMemoryCommitmentAnchorStore();
    const base = {
      commitmentId: "0xdeadbeef",
      memoId: TX,
      artifactHash: TX,
      attempts: 0,
    };
    expect(() =>
      anchors.put({ ...base, status: "anchored" }),
    ).toThrow(/txHash \+ blockNumber/);
    anchors.put({ ...base, status: "pending" });
    expect(() =>
      anchors.patch("0xdeadbeef", { status: "anchored" }),
    ).toThrow(/txHash \+ blockNumber/);
    // a real anchored write still lands
    anchors.patch("0xdeadbeef", {
      status: "anchored",
      txHash: TX,
      blockNumber: "1",
    });
    expect(anchors.get("0xdeadbeef")!.status).toBe("anchored");
  });

  it("resumePending re-attempts pending rows after restart", async () => {
    const artifact = await dogfoodArtifact();
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact, storedAt: new Date().toISOString() });
    anchors.put({
      commitmentId: artifact.commitmentId.value,
      memoId: TX,
      artifactHash: artifact.artifactHash.value as Hex,
      status: "pending",
      attempts: 4,
    });
    const s = sched();
    let calls = 0;
    createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        calls++;
        return { txHash: TX, blockNumber: 9n };
      },
      schedule: s.schedule,
    }).resumePending();
    await s.flush();
    expect(calls).toBe(1);
    const rec = anchors.get(artifact.commitmentId.value)!;
    expect(rec.status).toBe("anchored");
    // M-2: resume keeps the remaining budget — 4 seeded + 1 resume
    // send = 5; resetting to 0 let crash-loops never reach failed_final.
    expect(rec.attempts).toBe(5);
  });

  it("retry: missing record / already anchored / artifact missing", async () => {
    const anchors = createMemoryCommitmentAnchorStore();
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts: { get: () => undefined },
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => ({ txHash: TX, blockNumber: 1n }),
      schedule: sched().schedule,
    });
    expect((await anchorer.retry("0xmissing")).ok).toBe(false);
    const seeded: CommitmentAnchorRecord = {
      commitmentId: "0xgone",
      memoId: TX,
      artifactHash: TX,
      status: "failed_final",
      attempts: 8,
    };
    anchors.put(seeded);
    expect((await anchorer.retry("0xgone")).error).toBe(
      "commitment artifact not found",
    );
    anchors.patch("0xgone", {
      status: "anchored",
      txHash: TX,
      blockNumber: "3",
    });
    const done = await anchorer.retry("0xgone");
    expect(done).toEqual({ ok: true, status: "anchored", txHash: TX });
  });
});
