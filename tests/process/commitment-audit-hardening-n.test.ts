/** 237-10 round-4 hardening (N-17..N-26) — split from
 *  commitment-audit-hardening.test.ts under the token limit. */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import { createMemoryCommitmentAnchorStore } from "../../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../../src/server/lib/process/commitment/anchor-outbox";
import { createFindAnchor } from "../../src/server/lib/verify/find-anchor";
import { withFileLock } from "../../src/server/lib/json-file-lock";
import { CANDIDATE_REJECTION } from "../../src/server/lib/process/commitment/candidate";
import { buildCandidate } from "../../src/server/lib/process/commitment/candidate";
import {
  CHAIN, MEMO, POLICY, SELF, TEST_KEY, TX,
  dogfoodAccepted, events, refOf, registry, sched,
} from "./hardening-fixtures";

describe("237-10 round-4 hardening", () => {
  it("N-1: chain lookup runs BEFORE the first send (no attempts>0 gate)", async () => {
    const created = await createCommitment(await dogfoodAccepted(), {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    if (!created.ok) throw new Error("must create");
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact: created.artifact, storedAt: "t" });
    const s = sched();
    const order: string[] = [];
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      findAnchor: async () => {
        order.push("lookup");
        return null;
      },
      send: async () => {
        order.push("send");
        return { txHash: TX, blockNumber: 4n };
      },
      schedule: s.schedule,
    });
    anchorer.enqueue(created.artifact);
    await s.flush();
    expect(order).toEqual(["lookup", "send"]);
  });

  it("N-2: senderMatch:false never heals — squatter hit proceeds to send", async () => {
    const created = await createCommitment(await dogfoodAccepted(), {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    if (!created.ok) throw new Error("must create");
    const anchors = createMemoryCommitmentAnchorStore();
    const artifacts = createMemoryCommitmentStore();
    artifacts.put({ artifact: created.artifact, storedAt: "t" });
    const s = sched();
    let sends = 0;
    const anchorer = createCommitmentAnchorer({
      store: anchors,
      artifacts,
      memo: MEMO,
      selfAddress: SELF,
      expectedSigner: createCommitmentSigner(TEST_KEY, CHAIN).address,
      chainId: CHAIN,
      // Squatter's tx carrying the same memoId + artifactHash — the
      // engine must NOT anchor onto it (F-5 would lock it forever).
      findAnchor: async () => ({
        txHash: "0xsquat" as Hex,
        blockNumber: 1n,
        memoData: created.artifact.artifactHash.value as Hex,
        senderMatch: false,
      }),
      send: async () => {
        sends++;
        return { txHash: TX, blockNumber: 4n };
      },
      schedule: s.schedule,
    });
    anchorer.enqueue(created.artifact);
    await s.flush();
    expect(sends).toBe(1);
    expect(anchors.get(created.artifact.commitmentId.value)!.txHash).toBe(TX);
  });

  it("N-19: a getBlockNumber throw propagates — never a fail-open null", async () => {
    const findAnchor = createFindAnchor({
      read: {
        getLogs: async () => [],
        getBlock: async () => ({ timestamp: 0n }),
        getBlockNumber: async () => {
          throw new Error("429 rate limited");
        },
      } as never,
      memo: MEMO,
    });
    await expect(findAnchor(TX)).rejects.toThrow("429 rate limited");
  });

  it("N-18: a 1000-block-cap relay still resolves via adaptive window", async () => {
    let calls = 0;
    const findAnchor = createFindAnchor({
      read: {
        getLogs: async (a: { fromBlock?: bigint; toBlock?: bigint }) => {
          calls++;
          const span = (a.toBlock ?? 0n) - (a.fromBlock ?? 0n);
          if (span > 999n) {
            throw new Error("Exceeded maximum block range: 1000");
          }
          return [];
        },
        getBlock: async () => ({ timestamp: 0n }),
        getBlockNumber: async () => 5_000n,
      } as never,
      memo: MEMO,
      fromBlock: 2_000n,
    });
    expect(await findAnchor(TX)).toBeNull();
    expect(calls).toBe(4); // 2500-block span ÷ default 1000 window
  });

  it("N-17: first write into a non-existent directory works", () => {
    const dir = mkdtempSync(join(tmpdir(), "n17-"));
    try {
      const nested = join(dir, "fresh", "sub", "store.json");
      const out = withFileLock(nested, () => "ok");
      expect(out).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N-8/N-23: a stale lock from a dead pid is broken, not waited on", () => {
    const dir = mkdtempSync(join(tmpdir(), "n23-"));
    try {
      const f = join(dir, "store.json");
      // A lock whose holder pid can't exist — stale by pid-death.
      writeFileSync(`${f}.lock`, "4294967.0.deadbeef");
      const out = withFileLock(f, () => "acquired");
      expect(out).toBe("acquired");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N-22: a verdict-only causation set is rejected at build", async () => {
    const verify = events.find((e) => e.kind === "verify" && e.seq === 6)!;
    const vp = await registry.project({
      ...verify,
      payload: { ...verify.payload, policyRef: POLICY },
    });
    const built = buildCandidate(vp, {
      hopEventRefs: [refOf(vp)], // only the verdict's own ref
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.rejection.code).toBe(CANDIDATE_REJECTION.CAUSATION_INVALID);
  });

  it("N-20: a re-signed forgery (evaluator = attacker key) fails the eaas gate", async () => {
    const { createVerdictSigner } = await import(
      "../../src/server/lib/eaas/verdict"
    );
    const { issueVerdict } = await import("../../src/server/lib/eaas/index");
    const { createJsonVerdictStore } = await import(
      "../../src/server/lib/eaas/store"
    );
    const { createAnchorer, createMemoryAnchorStore } = await import(
      "../../src/server/lib/eaas/anchor"
    );
    const dir = mkdtempSync(join(tmpdir(), "n20-"));
    try {
      // Attacker signs a verdict with THEIR key — evaluator field = them.
      const evilKey = `0x${"99".repeat(32)}`;
      const evil = createVerdictSigner(evilKey, CHAIN);
      const forged = {
        artifact: (
          await issueVerdict(
            { policy: "deliverable-present", deliverable: { data: { x: 1 } } },
            { signer: evil, store: createJsonVerdictStore(join(dir, "v.json")) },
          )
        ).artifact,
      };
      const legit = createVerdictSigner(TEST_KEY, CHAIN);
      let sends = 0;
      const anchorer = createAnchorer({
        store: createMemoryAnchorStore(),
        verdicts: { get: () => forged as never },
        memo: `0x${"44".repeat(20)}`,
        selfAddress: SELF,
        expectedEvaluator: legit.address as `0x${string}`,
        send: async () => {
          sends++;
          return { txHash: TX, blockNumber: 5n };
        },
        retries: 3,
        backoffMs: 1,
        schedule: sched().schedule,
      });
      anchorer.enqueue(forged as never);
      await new Promise<void>((r) => setImmediate(r));
      expect(sends).toBe(0); // evaluator ≠ expected → refused before gas
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
