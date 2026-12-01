import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import {
  createJsonCommitmentStore,
  createMemoryCommitmentStore,
} from "../../src/server/lib/process/commitment/store";
import {
  createJsonCommitmentAnchorStore,
  createMemoryCommitmentAnchorStore,
} from "../../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../../src/server/lib/process/commitment/anchor-outbox";
import { artifactIntegrityIssues } from "../../src/server/lib/process/commitment/integrity";
import {
  CHAIN, MEMO, SELF, TEST_KEY, TX,
  POLICY_DEF, POLICY_DEF_HASH,
  dogfoodAccepted, eventById, registry, resolver, sched,
} from "./hardening-fixtures";
import type { StateTransitionCommitment } from "../../src/server/lib/process/commitment/artifact";
import type { VerificationResult } from "../../src/server/lib/process/commitment/verification-types";

describe("237-10 audit hardening", () => {
  it("C-1: corrupt commitments file THROWS (fail-closed) — never silently empties the store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c237-"));
    const path = join(dir, "commitments.json");
    try {
      const store = createJsonCommitmentStore(path);
      const artifact = (
        await createCommitment(await dogfoodAccepted(), {
          signer: createCommitmentSigner(TEST_KEY, CHAIN),
          store: createMemoryCommitmentStore(),
        })
      ) as { artifact: StateTransitionCommitment };
      store.put({ artifact: artifact.artifact, storedAt: "2026-01-01T00:00:00Z" });
      writeFileSync(path, '{"commitments":{"x":{"artifact":TRUNCATED');
      expect(() => store.list(10)).toThrow();
      expect(() => store.get("x")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("C-1: anchor-store corrupt throws; patch on missing throws; anchored→pending put refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c237-"));
    const path = join(dir, "anchors.json");
    try {
      writeFileSync(path, "not json");
      const store = createJsonCommitmentAnchorStore(path);
      expect(() => store.list()).toThrow();
      writeFileSync(path, JSON.stringify({ anchors: {} }));
      expect(() =>
        store.patch("missing", { status: "pending" }),
      ).toThrow(/missing/);
      store.put({
        commitmentId: "c1",
        memoId: TX,
        artifactHash: TX,
        status: "anchored",
        attempts: 1,
        txHash: TX,
        blockNumber: "9",
      });
      expect(() =>
        store.put({
          commitmentId: "c1",
          memoId: TX,
          artifactHash: TX,
          status: "pending",
          attempts: 0,
        }),
      ).toThrow(/regression/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("C-2: onAnchored throwing cannot resend or regress — row stays anchored, one send", async () => {
    const artifact = (
      await createCommitment(await dogfoodAccepted(), {
        signer: createCommitmentSigner(TEST_KEY, CHAIN),
        store: createMemoryCommitmentStore(),
      })
    );
    if (!("artifact" in artifact)) throw new Error("must create");
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact: artifact.artifact, storedAt: "t" });
    const s = sched();
    let calls = 0;
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        calls++;
        return { txHash: TX, blockNumber: 4n };
      },
      schedule: s.schedule,
      onAnchored: () => {
        throw new Error("projector exploded");
      },
    });
    anchorer.enqueue(artifact.artifact);
    await s.flush();
    const rec = anchors.get(artifact.artifact.commitmentId.value)!;
    expect(calls).toBe(1);
    expect(rec.status).toBe("anchored");
    expect(rec.txHash).toBe(TX);
    expect(s.q).toHaveLength(0); // nothing rescheduled after confirm
  });

  it("H-6: a retry during an in-flight send coalesces — one onchain write", async () => {
    const created = await createCommitment(await dogfoodAccepted(), {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    if (!created.ok) throw new Error("must create");
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact: created.artifact, storedAt: "t" });
    const s = sched();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        calls++;
        await gate;
        return { txHash: TX, blockNumber: 5n };
      },
      schedule: s.schedule,
    });
    anchorer.enqueue(created.artifact);
    s.q.shift()!.fn(); // attempt in-flight — send blocked on gate
    const retryP = anchorer.retry(created.artifact.commitmentId.value);
    release();
    await retryP;
    expect(calls).toBe(1);
    expect(anchors.get(created.artifact.commitmentId.value)!.status).toBe(
      "anchored",
    );
  });

  it("H-2: dedup hit still enqueues + sweepUnanchored heals the put→enqueue crash gap", async () => {
    const accepted = await dogfoodAccepted();
    const store = createMemoryCommitmentStore();
    let enqueued = 0;
    const deps = {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store,
      anchors: { enqueue: () => enqueued++ },
    };
    const first = await createCommitment(accepted, deps);
    const second = await createCommitment(accepted, deps);
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.created).toBe(false);
      expect(second.code).toBe("EXISTS"); // M-1: dedup ≠ fresh write
      expect(second.storedAt).toBe(first.storedAt);
    }
    expect(enqueued).toBe(2); // dedup hit re-enqueues (heals a lost row)

    const anchors = createMemoryCommitmentAnchorStore();
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts: store,
      memo: MEMO,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => ({ txHash: TX, blockNumber: 1n }),
      schedule: () => {},
    });
    expect(anchorer.sweepUnanchored(store.list(10))).toBe(1);
    expect(anchorer.sweepUnanchored(store.list(10))).toBe(0); // idempotent
  });

  it("H-1: same transition + different sealed content → COMMITMENT_CONFLICT", async () => {
    const accepted = await dogfoodAccepted();
    const store = createMemoryCommitmentStore();
    const deps = {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store,
    };
    const first = await createCommitment(accepted, deps);
    expect(first.ok).toBe(true);
    // same dedup key (subject/from/to/causation) — extra settlement ref
    // changes SEALED content: first-write-wins must not hide it.
    const mutated: VerificationResult = {
      ...accepted,
      candidate: {
        ...accepted.candidate,
        relatedSettlementRefs: [
          { spec: "econ-events/1", id: "ev:supply_chain:dogfood-fish-114:5" },
        ],
      },
    };
    const conflict = await createCommitment(mutated, deps);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe("COMMITMENT_CONFLICT");
      expect(conflict.conflicts?.length).toBeGreaterThan(0);
    }
  });

  it("H-4: tampered artifact never reaches the chain — integrity gate → failed_final, zero sends", async () => {
    const created = await createCommitment(await dogfoodAccepted(), {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    if (!created.ok) throw new Error("must create");
    const tampered: StateTransitionCommitment = {
      ...created.artifact,
      toState: "supply-chain.x-1", // hash no longer recomputes
    };
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact: tampered, storedAt: "t" });
    const s = sched();
    let calls = 0;
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      send: async () => {
        calls++;
        return { txHash: TX, blockNumber: 1n };
      },
      schedule: s.schedule,
    });
    anchorer.enqueue(tampered);
    await s.flush();
    expect(calls).toBe(0);
    const rec = anchors.get(tampered.commitmentId.value)!;
    expect(rec.status).toBe("failed_final");
    expect(rec.lastError).toMatch(/integrity/);
  });

  it("integrity: valid artifact clean; forged field/wrong signer flagged", async () => {
    const created = await createCommitment(await dogfoodAccepted(), {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    if (!created.ok) throw new Error("must create");
    expect(
      artifactIntegrityIssues(created.artifact, {
        expectedSigner: privateKeyToAccount(TEST_KEY as Hex).address,
        chainId: CHAIN,
      }),
    ).toEqual([]);
    expect(
      artifactIntegrityIssues({ ...created.artifact, fromState: "x.y-1" })
        .length,
    ).toBeGreaterThan(0);
    expect(
      artifactIntegrityIssues(created.artifact, {
        expectedSigner: SELF, // not the signing key
        chainId: CHAIN,
      }).length,
    ).toBeGreaterThan(0);
  });

  it("H-3: a candidate without an accepting verdict in its causation chain → NO_ACCEPTING_VERDICT", async () => {
    const accepted = await dogfoodAccepted();
    const r = await verifyCandidate(accepted.candidate, {
      events: { get: async (ref) => eventById.get(ref.id) ?? null },
      verdicts: { project: async () => null }, // ledger projects nothing
      resolver,
      policies: {
        get: async () => ({
          definition: POLICY_DEF,
          policyHash: POLICY_DEF_HASH,
        }),
      },
      chainId: CHAIN,
    });
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict === "REJECTED") {
      expect(r.reasons.map((x) => x.code)).toContain("NO_ACCEPTING_VERDICT");
    }
  });

  // 237-10 re-audit round 2 -----------------------------------------------

  it("F-1: subject B can't ride subject A's pass verdict — verdict subject must equal candidate.subjectAssetRef", async () => {
    const accepted = await dogfoodAccepted();
    // The dogfood causation chain ends in a verdict that passed for the
    // fish shipment. Re-point the candidate's PRIMARY reference at a
    // different shipment — the SAME verdict must not carry it
    // (pre-fix: ACCEPTED; N-16: mutate externalReferences[0].value,
    // not a stray top-level key).
    const refs = accepted.candidate.subjectAssetRef.externalReferences.map(
      (r, i) => (i === 0 ? { ...r, value: "shp-SQUATTER-999" } : r),
    );
    const ridden = {
      ...accepted.candidate,
      subjectAssetRef: {
        ...accepted.candidate.subjectAssetRef,
        externalReferences: refs,
      },
    };
    const r = await verifyCandidate(ridden, {
      events: { get: async (ref) => eventById.get(ref.id) ?? null },
      verdicts: { project: (ev) => registry.project(ev) },
      resolver,
      policies: {
        get: async () => ({
          definition: POLICY_DEF,
          policyHash: POLICY_DEF_HASH,
        }),
      },
      chainId: CHAIN,
    });
    expect(r.verdict).toBe("REJECTED");
    if (r.verdict === "REJECTED") {
      expect(r.reasons.map((x) => x.code)).toContain("NO_ACCEPTING_VERDICT");
    }
  });

  it("F-2: eaas anchor store fails closed on corrupt JSON + confirmed write never resends", async () => {
    const { createJsonAnchorStore, createAnchorer } = await import(
      "../../src/server/lib/eaas/anchor"
    );
    const dir = mkdtempSync(join(tmpdir(), "eaas-anchor-"));
    try {
      const file = join(dir, "anchors.json");
      writeFileSync(file, "{corrupt-json");
      const corrupt = createJsonAnchorStore(file);
      expect(() => corrupt.list()).toThrow(); // fail-closed, never {}

      // Post-confirm no-resend: send resolves once; a second trigger
      // (resumePending) must see the anchored row and not re-send.
      const okStore = createJsonAnchorStore(join(dir, "ok.json"));
      let sends = 0;
      // N-7: the attempt integrity-gates the artifact — a real signed
      // verdict is required for the send path to run at all.
      const { createVerdictSigner } = await import(
        "../../src/server/lib/eaas/verdict"
      );
      const { issueVerdict } = await import("../../src/server/lib/eaas/index");
      const { createJsonVerdictStore } = await import(
        "../../src/server/lib/eaas/store"
      );
      const vsigner = createVerdictSigner(TEST_KEY, CHAIN);
      const storedVerdict = {
        artifact: (
          await issueVerdict(
            { policy: "deliverable-present", deliverable: { data: { x: 1 } } },
            { signer: vsigner, store: createJsonVerdictStore(join(dir, "v.json")) },
          )
        ).artifact,
        consumerWallet: "0x1111111111111111111111111111111111111111",
      };
      const s = sched();
      const anchorer = createAnchorer({
        store: okStore,
        verdicts: { get: () => storedVerdict },
        memo: `0x${"44".repeat(20)}`,
        selfAddress: SELF,
        expectedEvaluator: vsigner.address as `0x${string}`,
        send: async () => {
          sends++;
          return { txHash: TX, blockNumber: 5n };
        },
        retries: 3,
        backoffMs: 1,
        schedule: s.schedule,
      });
      anchorer.enqueue(storedVerdict);
      await s.flush();
      expect(sends).toBe(1);
      anchorer.resumePending(); // anchored row → nothing to re-attempt
      await s.flush();
      expect(sends).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
