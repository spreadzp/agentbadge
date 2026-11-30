/** 237-10 round-4 hardening (N-17..N-26) — split from
 *  commitment-audit-hardening.test.ts under the token limit. */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
          // Cap BELOW the 1000 default → the first request hits the
          // clamp, w shrinks to 100 and stays learned across pages.
          if (span > 99n) {
            throw new Error("Exceeded maximum block range: 100");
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
    // 1 capped call + 3000-block span ÷ learned 100-block window = 32.
    expect(calls).toBe(32);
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
      // A lock older than STALE_MS — the mtime rule breaks it.
      writeFileSync(`${f}.lock`, "4294967.0.deadbeef");
      utimesSync(`${f}.lock`, new Date(0), new Date(0));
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
      const s = sched();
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
        schedule: s.schedule,
      });
      anchorer.enqueue(forged as never);
      await s.flush(); // N-33: actually run the attempt
      expect(sends).toBe(0); // evaluator ≠ expected → refused before gas
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("N-27: mirror DESC results — the LATEST sender-matching log wins", async () => {
    const { encodeAbiParameters } = await import("viem");
    const enc = (memo: Hex) =>
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes" },
          { type: "uint256" },
        ],
        [`0x${"00".repeat(32)}`, memo, 0n],
      );
    const OLD_WRONG = `0x${"aa".repeat(32)}` as Hex;
    const NEW_RIGHT = `0x${"bb".repeat(32)}` as Hex;
    // Mirror returns DESC: newest (correct) first, old (wrong) second.
    const findAnchor = createFindAnchor({
      read: {
        getLogs: async () => [],
        getBlock: async () => ({ timestamp: 0n }),
        getBlockNumber: async () => 100n,
      } as never,
      memo: MEMO,
      expectedSender: SELF,
      mirrorLogs: async () => [
        { transactionHash: TX, blockNumber: 90n, timestamp: "90.000000002", sender: SELF, data: enc(NEW_RIGHT) },
        { transactionHash: TX, blockNumber: 50n, timestamp: "50.000000001", sender: SELF, data: enc(OLD_WRONG) },
      ],
    });
    const hit = await findAnchor(TX);
    expect(hit?.memoData).toBe(NEW_RIGHT); // newest wins, not oldest
    expect(hit?.senderMatch).toBe(true);
  });

  it("N-32: squatter-only mirror hits fall through to the RPC scan", async () => {
    const { encodeAbiParameters } = await import("viem");
    const enc = (memo: Hex) =>
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes" },
          { type: "uint256" },
        ],
        [`0x${"00".repeat(32)}`, memo, 0n],
      );
    const SQUAT = `0x${"77".repeat(20)}` as `0x${string}`;
    const OUR = `0x${"cc".repeat(32)}` as Hex;
    let rpcCalls = 0;
    const findAnchor = createFindAnchor({
      read: {
        getLogs: async () => {
          rpcCalls++;
          return rpcCalls === 1
            ? [{
                transactionHash: TX,
                blockNumber: 42n,
                args: { sender: SELF, memo: OUR },
              }]
            : [];
        },
        getBlock: async () => ({ timestamp: 0n }),
        getBlockNumber: async () => 50n,
      } as never,
      memo: MEMO,
      expectedSender: SELF,
      lookbackBlocks: 100n,
      mirrorLogs: async () => [
        { transactionHash: TX, blockNumber: 10n, timestamp: "10.000000000", sender: SQUAT, data: enc(OUR) },
      ],
    });
    const hit = await findAnchor(TX);
    expect(rpcCalls).toBeGreaterThan(0); // squatter flood can't hide us
    expect(hit?.memoData).toBe(OUR);
    expect(hit?.senderMatch).toBe(true);
  });

  it("N-21: lookup errors run on their own budget before send retries burn", async () => {
    const { createAnchorer, createMemoryAnchorStore } = await import(
      "../../src/server/lib/eaas/anchor"
    );
    const { createVerdictSigner } = await import(
      "../../src/server/lib/eaas/verdict"
    );
    const { issueVerdict } = await import("../../src/server/lib/eaas/index");
    const { createJsonVerdictStore } = await import(
      "../../src/server/lib/eaas/store"
    );
    const dir = mkdtempSync(join(tmpdir(), "n21-"));
    try {
      const signer = createVerdictSigner(TEST_KEY, CHAIN);
      const stored = await issueVerdict(
        { policy: "deliverable-present", deliverable: { data: { x: 1 } } },
        { signer, store: createJsonVerdictStore(join(dir, "v.json")) },
      );
      const store = createMemoryAnchorStore();
      const s = sched();
      let sends = 0;
      let lookups = 0;
      const anchorer = createAnchorer({
        store,
        verdicts: { get: () => stored as never },
        memo: `0x${"44".repeat(20)}`,
        selfAddress: SELF,
        expectedEvaluator: signer.address as `0x${string}`,
        findAnchor: async () => {
          lookups++;
          throw new Error("rpc down");
        },
        send: async () => {
          sends++;
          return { txHash: TX, blockNumber: 5n };
        },
        retries: 3,
        backoffMs: 1,
        schedule: s.schedule,
      });
      anchorer.enqueue(stored as never);
      const vid = stored.artifact.verdictId as Hex;
      // flush() drains the whole retry chain to exhaustion: 25 lookups
      // on their own budget, then the 3 send-retry escalations — with
      // ZERO sends and ~27 lookups (not 3).
      await s.flush();
      expect(store.get(vid)?.status).toBe("failed");
      expect(lookups).toBeGreaterThan(24);
      expect(sends).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N-24: putIfAbsent — a racing enqueue can't reset an existing row", () => {
    const store = createMemoryCommitmentAnchorStore();
    const row = {
      commitmentId: "c1",
      memoId: TX,
      artifactHash: TX,
      status: "pending" as const,
      attempts: 2,
    };
    expect(store.putIfAbsent(row)).toBe(true);
    expect(
      store.putIfAbsent({ ...row, status: "pending", attempts: 0 }),
    ).toBe(false);
    expect(store.get("c1")?.attempts).toBe(2); // untouched
  });

  it("N-25: write-side validation — a malformed put can't brick the store", () => {
    const store = createMemoryCommitmentAnchorStore();
    expect(() =>
      store.put({
        commitmentId: "c2",
        memoId: TX,
        artifactHash: TX,
        status: "bogus" as never,
        attempts: 0,
      }),
    ).toThrow(/malformed/);
    expect(store.list()).toHaveLength(0); // nothing persisted
  });
  it("N-39: same-block mirror logs — higher log_index wins", async () => {
    const { encodeAbiParameters } = await import("viem");
    const enc = (memo: Hex) =>
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes" }, { type: "uint256" }],
        [`0x${"00".repeat(32)}`, memo, 0n],
      );
    const OLD_WRONG = `0x${"aa".repeat(32)}` as Hex;
    const NEW_RIGHT = `0x${"bb".repeat(32)}` as Hex;
    // Same block 90, mirror DESC index order: newest (index 2) first.
    const findAnchor = createFindAnchor({
      read: {
        getLogs: async () => [],
        getBlock: async () => ({ timestamp: 0n }),
        getBlockNumber: async () => 100n,
      } as never,
      memo: MEMO,
      expectedSender: SELF,
      mirrorLogs: async () => [
        { transactionHash: TX, blockNumber: 90n, index: 2, timestamp: "90.000000003", sender: SELF, data: enc(NEW_RIGHT) },
        { transactionHash: TX, blockNumber: 90n, index: 1, timestamp: "90.000000001", sender: SELF, data: enc(OLD_WRONG) },
        { transactionHash: TX, blockNumber: 90n, index: 0, timestamp: "90.000000000", sender: SELF, data: enc(OLD_WRONG) },
      ],
    });
    const hit = await findAnchor(TX);
    expect(hit?.memoData).toBe(NEW_RIGHT); // index 2 wins within the block
  });

  it("N-40: a failed fn can't unlink a successor's live lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "n40-"));
    try {
      const f = join(dir, "store.json");
      // Inside fn, a successor's token lands on the lock path (stale-
      // broken while we were suspended). fn throws → the catch must
      // NOT unlink their lock.
      expect(() =>
        withFileLock(f, () => {
          writeFileSync(`${f}.lock`, "successor-token");
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(existsSync(`${f}.lock`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("N-50: same-block cross-tx ordering uses consensus timestamp, not index", async () => {
    const { encodeAbiParameters } = await import("viem");
    const enc = (memo: Hex) =>
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes" }, { type: "uint256" }],
        [`0x${"00".repeat(32)}`, memo, 0n],
      );
    const OLD_WRONG = `0x${"aa".repeat(32)}` as Hex;
    const NEW_RIGHT = `0x${"bb".repeat(32)}` as Hex;
    // List order and index both say OLD is newest (desc + index 2 vs
    // index 0), but the consensus TIMESTAMP says NEW is later — the
    // sort must consult ts, not index (N-50).
    const findAnchor = createFindAnchor({
      read: {
        getLogs: async () => [],
        getBlock: async () => ({ timestamp: 0n }),
        getBlockNumber: async () => 100n,
      } as never,
      memo: MEMO,
      expectedSender: SELF,
      mirrorLogs: async () => [
        { transactionHash: TX, blockNumber: 90n, index: 2, timestamp: "90.000000001", sender: SELF, data: enc(OLD_WRONG) },
        { transactionHash: TX, blockNumber: 90n, index: 0, timestamp: "90.000000009", sender: SELF, data: enc(NEW_RIGHT) },
      ],
    });
    const hit = await findAnchor(TX);
    expect(hit?.memoData).toBe(NEW_RIGHT); // later consensus ts wins
  });

  it("N-48: createMirrorLogs issues a bounded timestamp range", async () => {
    const { createMirrorLogs } = await import(
      "../../src/server/lib/verify/find-anchor"
    );
    const urls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (u: unknown) => {
      urls.push(String(u));
      return {
        ok: true,
        json: async () => ({ logs: [] }),
      } as Response;
    }) as typeof fetch;
    try {
      const ml = createMirrorLogs("https://mirror.test");
      await ml({ contract: MEMO, memoId: TX, sender: SELF });
    } finally {
      globalThis.fetch = orig;
    }
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("timestamp=gte:");
    expect(urls[0]).toContain("timestamp=lte:");
    expect(urls[0]).toContain("topic1=0x"); // sender pinned
    // ≤ 7-day window (mirror rejects wider ranges)
    const gte = Number(/timestamp=gte:(\d+)\./.exec(urls[0])![1]);
    const lte = Number(/timestamp=lte:(\d+)\./.exec(urls[0])![1]);
    expect(lte - gte).toBeLessThanOrEqual(7 * 86_400);
  });

  it("N-41: withDeadline clears its timer and rejects on a hang", async () => {
    const { withDeadline } = await import(
      "../../src/server/lib/with-deadline"
    );
    await expect(
      withDeadline(new Promise(() => {}), 5),
    ).rejects.toThrow("findAnchor timed out");
    // loser resolves later — the process must not carry a live timer
    await expect(withDeadline(Promise.resolve(7), 5_000)).resolves.toBe(7);
  });

  it("N-47: NaN attempts is rejected on write", () => {
    const store = createMemoryCommitmentAnchorStore();
    expect(() =>
      store.put({
        commitmentId: "c3",
        memoId: TX,
        artifactHash: TX,
        status: "pending",
        attempts: NaN,
      }),
    ).toThrow(/malformed/);
  });
});
