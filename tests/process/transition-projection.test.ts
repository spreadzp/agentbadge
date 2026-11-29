/**
 * SLICE-237-6: StateTransitionProjection — rebuildable query fold
 * over artifacts + anchor records. Real rail for the artifact; the
 * db impl runs against a mock of the prisma-8 accessor (the typed
 * repo ships with the next @agentbadge/database version — contract +
 * migration landed in deploy/database this slice).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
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
import type { StateTransitionCommitment } from "../../src/server/lib/process/commitment/artifact";
import {
  artifactHashOf,
  commitmentKeyOf,
} from "../../src/server/lib/process/commitment/artifact";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import { createMemoryCommitmentAnchorStore } from "../../src/server/lib/process/commitment/anchor-store";
import type { CommitmentAnchorRecord } from "../../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../../src/server/lib/process/commitment/anchor-outbox";
import { InMemoryStateTransitionProjectionStore } from "@agentbadge/database";
import { getDatabase } from "../../src/server/lib/database";
import {
  commitmentProjector,
  getTransitionProjectionStore,
  projectionRowOf,
  rebuildTransitionProjection,
  setTransitionProjectionStoreForTesting,
  type TransitionProjectionStore,
} from "../../src/server/lib/process/commitment/projection";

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

/** Deterministic scheduler (eaas-anchor convention). */
function sched() {
  const q: { fn: () => void; ms: number }[] = [];
  return {
    q,
    schedule: (fn: () => void, ms: number) => void q.push({ fn, ms }),
    async flush() {
      while (q.length) {
        q.shift()!.fn();
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}

/**
 * Five distinct commitments for rebuild/history tests — the dogfood
 * rail produces ONE transition, so the other four are schema-true
 * variants: same subject, different toState + content key (a real
 * second transition would differ in exactly those fields).
 */
function variantArtifact(
  base: StateTransitionCommitment,
  i: number,
): StateTransitionCommitment {
  // 237-10: the projection fold's integrity gate rejects forged rows —
  // variants must recompute commitmentId + artifactHash honestly
  // (same field set integrity.ts rebuilds).
  const keyFields = {
    subjectAssetRef: base.subjectAssetRef,
    fromState: base.fromState,
    toState: `supply-chain.closed-${i}`,
    causationEventRefs: base.causationEventRefs,
  };
  const commitmentId = {
    ...base.commitmentId,
    value: commitmentKeyOf(keyFields),
  };
  const unsigned = {
    ...keyFields,
    schema: base.schema,
    commitmentId,
    policyHash: base.policyHash,
    evidenceRoot: base.evidenceRoot,
    verificationResult: base.verificationResult,
    verifierVersion: base.verifierVersion,
    ...(base.relatedSettlementRefs !== undefined
      ? { relatedSettlementRefs: base.relatedSettlementRefs }
      : {}),
    signature: base.signature,
  };
  return {
    ...unsigned,
    artifactHash: { ...base.artifactHash, value: artifactHashOf(unsigned) },
  };
}

const AT = (i: number) => `2026-11-28T0${i}:00:00.000Z`;

describe("state transition projection (SLICE-237-6)", () => {
  it("AC-1: table starts empty; creation flow fills a row and the anchor confirm updates it", async () => {
    const store = new InMemoryStateTransitionProjectionStore();
    expect(await store.listAll()).toEqual([]); // empty at start
    const projector = commitmentProjector(store);
    const anchors = createMemoryCommitmentAnchorStore();
    const s = sched();
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts: { get: () => undefined },
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => ({ txHash: TX, blockNumber: 42n }),
      schedule: s.schedule,
      onAnchored: (rec) => void projector.onAnchor(rec),
    });
    const accepted = await dogfoodAccepted();
    const storedAt = new Date().toISOString();
    const r = await createCommitment(accepted, {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
      anchors: anchorer,
    });
    if (!r.ok) throw new Error("must create");
    // creation-flow write: artifact + the just-enqueued anchor record
    await projector.onCreated(
      r.artifact,
      storedAt,
      anchors.get(r.artifact.commitmentId.value),
    );
    const row = await store.get(r.artifact.commitmentId.value);
    expect(row?.anchorStatus).toBe("pending");
    expect(row?.txHash).toBeNull();
    await s.flush();
    const anchored = await store.get(r.artifact.commitmentId.value);
    expect(anchored?.anchorStatus).toBe("anchored");
    expect(anchored?.txHash).toBe(TX);
  });

  it("projectionRowOf folds every column from SoT verbatim", async () => {
    const a = await dogfoodArtifact();
    const anchor: CommitmentAnchorRecord = {
      commitmentId: a.commitmentId.value,
      memoId: TX,
      artifactHash: a.artifactHash.value as Hex,
      status: "anchored",
      attempts: 1,
      txHash: TX,
      blockNumber: "7",
    };
    const row = projectionRowOf(a, "2026-11-28T10:00:00.000Z", anchor);
    const subject = a.subjectAssetRef.externalReferences[0]!;
    expect(row).toEqual({
      commitmentId: a.commitmentId.value,
      subjectNamespace: subject.namespace,
      subjectRefType: subject.referenceType,
      subjectValue: subject.value,
      fromState: a.fromState,
      toState: a.toState,
      commitmentHash: a.artifactHash.value,
      policyHash: a.policyHash.value,
      evidenceRoot: a.evidenceRoot.value,
      verificationResult: "ACCEPTED",
      anchorStatus: "anchored",
      txHash: TX,
      subjectAssetRef: a.subjectAssetRef,
      sourceEventRefs: a.causationEventRefs,
      createdAt: "2026-11-28T10:00:00.000Z",
    });
    // no anchor record → "none" (Landmine: not from memory)
    const plain = projectionRowOf(a, "2026-11-28T10:00:00.000Z");
    expect(plain.anchorStatus).toBe("none");
    expect(plain.txHash).toBeNull();
  });

  it("AC-2: rebuild 5 stored artifacts → 5 exact rows, twice + onto a fresh (dropped) table bit-for-bit", async () => {
    const base = await dogfoodArtifact();
    const commitments = createMemoryCommitmentStore();
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = [0, 1, 2, 3, 4].map((i) => variantArtifact(base, i));
    for (const [i, a] of artifacts.entries()) {
      commitments.put({ artifact: a, storedAt: AT(i) });
    }
    // anchor fold states: pending / anchored / failed_final / none
    const mkAnchor = (
      a: StateTransitionCommitment,
      status: CommitmentAnchorRecord["status"],
      extra: Partial<CommitmentAnchorRecord> = {},
    ): CommitmentAnchorRecord => ({
      commitmentId: a.commitmentId.value,
      memoId: TX,
      artifactHash: a.artifactHash.value as Hex,
      status,
      attempts: 1,
      ...extra,
    });
    anchors.put(mkAnchor(artifacts[0]!, "pending"));
    anchors.put(
      mkAnchor(artifacts[1]!, "anchored", { txHash: TX, blockNumber: "9" }),
    );
    anchors.put(mkAnchor(artifacts[2]!, "failed_final"));
    const expected = artifacts.map((a, i) =>
      projectionRowOf(a, AT(i), anchors.get(a.commitmentId.value)),
    );
    const store = new InMemoryStateTransitionProjectionStore();
    const first = await rebuildTransitionProjection({
      commitments,
      anchors,
      store,
    });
    expect(first).toEqual({ rebuilt: 5 });
    expect(await store.listAll()).toEqual(expected);
    // anchored row carried txHash; "none" row has none
    expect((await store.get(artifacts[1]!.commitmentId.value))?.txHash).toBe(TX);
    expect(
      (await store.get(artifacts[3]!.commitmentId.value))?.anchorStatus,
    ).toBe("none");
    // second rebuild — identical content (idempotent)
    await rebuildTransitionProjection({ commitments, anchors, store });
    expect(await store.listAll()).toEqual(expected);
    // dropped table → same content
    const fresh = new InMemoryStateTransitionProjectionStore();
    await rebuildTransitionProjection({ commitments, anchors, store: fresh });
    expect(await fresh.listAll()).toEqual(await store.listAll());
  });

  it("AC-3: listBySubject returns the asset history ordered by createdAt", async () => {
    const base = await dogfoodArtifact();
    const commitments = createMemoryCommitmentStore();
    const artifacts = [4, 2, 0, 3, 1].map((i) => variantArtifact(base, i)); // shuffled writes
    for (const [ord, a] of artifacts.entries()) {
      commitments.put({ artifact: a, storedAt: AT(ord) });
    }
    const store = new InMemoryStateTransitionProjectionStore();
    await rebuildTransitionProjection({ commitments, store });
    const subject = base.subjectAssetRef.externalReferences[0]!;
    const history = await store.listBySubject({
      namespace: subject.namespace,
      referenceType: subject.referenceType,
      value: subject.value,
    });
    expect(history).toHaveLength(5);
    expect(history.map((r) => r.createdAt)).toEqual([AT(0), AT(1), AT(2), AT(3), AT(4)]);
    expect(history.map((r) => r.toState)).toEqual([
      "supply-chain.closed-4",
      "supply-chain.closed-2",
      "supply-chain.closed-0",
      "supply-chain.closed-3",
      "supply-chain.closed-1",
    ]);
    // a different subject is excluded
    const other = { ...subject, value: "other-asset" };
    expect(await store.listBySubject(other)).toEqual([]);
  });

  it("typed store: package InMemory satisfies TransitionProjectionStore (upsert idempotent, patch, subject query)", async () => {
    const base = await dogfoodArtifact();
    const store: TransitionProjectionStore =
      new InMemoryStateTransitionProjectionStore();
    const rows = [0, 1].map((i) =>
      projectionRowOf(variantArtifact(base, i), AT(i)),
    );
    await store.upsert(rows[0]!);
    await store.upsert(rows[0]!); // same key — no duplicate
    await store.upsert(rows[1]!);
    expect(await store.listAll()).toHaveLength(2);
    expect((await store.get(rows[0]!.commitmentId))?.toState).toBe(
      "supply-chain.closed-0",
    );
    await store.patch(rows[0]!.commitmentId, {
      anchorStatus: "anchored",
      txHash: TX,
    });
    expect(
      (await store.get(rows[0]!.commitmentId))?.anchorStatus,
    ).toBe("anchored");
    const subject = base.subjectAssetRef.externalReferences[0]!;
    expect(
      (
        await store.listBySubject({
          namespace: subject.namespace,
          referenceType: subject.referenceType,
          value: subject.value,
        })
      ).map((r) => r.commitmentId),
    ).toEqual([rows[0]!.commitmentId, rows[1]!.commitmentId]);
  });

  it("singleton resolves the database handle's stateTransitionProjections + test hook", () => {
    setTransitionProjectionStoreForTesting(undefined);
    expect(getTransitionProjectionStore()).toBe(
      getDatabase().stateTransitionProjections,
    );
    const injected = new InMemoryStateTransitionProjectionStore();
    setTransitionProjectionStoreForTesting(injected);
    expect(getTransitionProjectionStore()).toBe(injected);
    setTransitionProjectionStoreForTesting(undefined);
  });
});
