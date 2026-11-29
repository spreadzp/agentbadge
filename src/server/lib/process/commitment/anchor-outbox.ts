/**
 * SLICE-237-5: commitment anchor outbox — the async PENDING →
 * ANCHORED / FAILED_FINAL cycle (D-235-28, D-237-Q3). enqueue →
 * scheduled attempt → confirmed receipt → ANCHORED + txHash; failure →
 * attempts++ backoff base*2^(n-1); N=8 → terminal FAILED_FINAL,
 * reanimated ONLY by retry() — never endless PENDING, never a
 * compensating commitment. Finality policy = the shared SendAnchorFn
 * seam (mkEoaSend resolves on confirmed receipt).
 *
 * 237-10 audit fixes (C-2/H-6/M-2): the send is the ONLY retryable
 * step — post-confirm work can't resend or regress the row; a
 * per-commitment in-flight map coalesces concurrent triggers;
 * pending+txHash rows heal to anchored; integrity + row-hash gate
 * precede gas spend; resumePending keeps the remaining budget.
 * Cloned from eaas/anchor.ts createAnchorer; keyed by commitmentId.
 */
import type { Hex } from "viem";
import { logger } from "@agentbadge/passport/logger";
import type { SendAnchorFn } from "../../eaas/anchor";
import { commitmentMemoId } from "./anchor";
import type { CommitmentAnchorRecord, CommitmentAnchorStatus, CommitmentAnchorStore } from "./anchor-store";
import type { StateTransitionCommitment } from "./artifact";
import { createAttemptEngine } from "./outbox-attempt";
import type { StoredCommitment } from "./store";

/** D-237-Q3 — total attempts before FAILED_FINAL. */
export const COMMITMENT_ANCHOR_MAX_ATTEMPTS = 8;

export interface CommitmentAnchorerDeps {
  store: CommitmentAnchorStore;
  /** Commitment store — resumePending/retry reload the artifact body
   *  (anchor rows hold only ids+hashes; target/hash re-derive). */
  artifacts: { get(commitmentId: string): StoredCommitment | undefined };
  memo: `0x${string}`;
  /** Self-anchor fallback target — the ops EOA. */
  selfAddress: `0x${string}`;
  send: SendAnchorFn;
  /** Total attempts before failed_final — default 8 (D-237-Q3). */
  retries?: number;
  /** Base backoff ms — exponential base * 2^(attempt-1). */
  backoffMs?: number;
  /** Timer override for tests. */
  schedule?: (fn: () => void, ms: number) => void;
  /** Optional memo-target override (e.g. subject agent wallet). */
  target?: `0x${string}`;
  /** Expected EIP-712 signer + chain — REQUIRED (237-10 F-3): the
   *  signature leg of the pre-send integrity gate is the only thing
   *  that binds artifact content to the signing identity; without it
   *  a store-writer can rehash a tampered row and sail through. */
  expectedSigner: string;
  chainId: number;
  /** 237-10 F-4: before spending gas on a retry, look the memoId up
   *  onchain — a confirmed-but-unrecorded anchor heals the row instead
   *  of broadcasting a duplicate memo. */
  findAnchor?: (memoId: Hex) => Promise<{
    txHash: Hex;
    blockNumber: bigint;
    memoData: Hex;
  } | null>;
  /** 237-6 hook — fires after a confirmed anchor so the projection can
   *  refresh anchorStatus. Identity notification; a consumer failure
   *  does not un-anchor the tx (structurally enforced — C-2). F-11:
   *  never awaited in-flight — a hung consumer can't stall retry(). */
  onAnchored?: (rec: CommitmentAnchorRecord) => void | Promise<void>;
}

export interface CommitmentAnchorer {
  /** First-write-wins — creates the PENDING row + schedules the first
   *  attempt; repeat enqueues no-op (double sends can't happen). */
  enqueue(artifact: StateTransitionCommitment): void;
  /** Manual reanimate (D-237-Q3) — fresh budget + ONE inline attempt;
   *  further failures stay pending for backoff/resume. */
  retry(commitmentId: string): Promise<{
    ok: boolean;
    status?: CommitmentAnchorStatus;
    txHash?: Hex;
    error?: string;
  }>;
  /** Re-attempt PENDING rows after a restart — failed_final never
   *  auto-resumes (Q3 manual-only). Keeps remaining budget (M-2). */
  resumePending(): void;
  /** 237-10 H-2: enqueue artifacts lacking an anchor row (the
   *  put→enqueue crash gap). First-write-wins; returns count. */
  sweepUnanchored(artifacts: readonly StoredCommitment[]): number;
}

export function createCommitmentAnchorer(
  deps: CommitmentAnchorerDeps,
): CommitmentAnchorer {
  const engine = createAttemptEngine(deps);

  const enqueue = (artifact: StateTransitionCommitment) => {
    const commitmentId = artifact.commitmentId.value;
    // first-write-wins: an existing row means the job already exists —
    // in-flight (pending), done (anchored), or awaiting manual retry.
    if (deps.store.get(commitmentId)) return;
    deps.store.put({
      commitmentId,
      memoId: commitmentMemoId(commitmentId),
      artifactHash: artifact.artifactHash.value as Hex,
      status: "pending",
      attempts: 0,
    });
    engine.armTimer(commitmentId, artifact, 0);
  };

  return {
    enqueue,
    async retry(commitmentId) {
      // H-6: an in-flight attempt owns this row — wait it out first.
      // (attempt() itself coalesces; waiting the running flight first
      // keeps the manual retry from queueing behind itself.)
      // F-19: invalidate timers armed by the old chain — the manual
      // retry runs its own attempt inline, no second chain accrues.
      engine.invalidate(commitmentId);
      const rec = deps.store.get(commitmentId);
      if (!rec) return { ok: false, error: "anchor record not found" };
      if (rec.status === "anchored") {
        return { ok: true, status: "anchored", txHash: rec.txHash };
      }
      const stored = deps.artifacts.get(commitmentId);
      if (!stored) {
        return { ok: false, error: "commitment artifact not found" };
      }
      // fresh attempt budget — manual retry is the acknowledged
      // reanimate path (Q3), not a silent loop.
      deps.store.patch(commitmentId, {
        status: "pending",
        attempts: 0,
        lastError: undefined,
      });
      await engine.attempt(commitmentId, stored.artifact);
      const after = deps.store.get(commitmentId);
      return {
        ok: after?.status === "anchored",
        status: after?.status,
        txHash: after?.txHash,
        error: after?.lastError,
      };
    },
    resumePending() {
      let n = 0;
      for (const rec of deps.store.list()) {
        if (rec.status !== "pending") continue;
        const stored = deps.artifacts.get(rec.commitmentId);
        if (!stored) {
          logger.warn("commitment anchor pending but artifact missing", {
            commitmentId: rec.commitmentId,
          });
          continue;
        }
        // M-2: keep remaining budget — resetting to zero on every
        // restart let crash-loops never reach failed_final.
        engine.armTimer(rec.commitmentId, stored.artifact, 0);
        n++;
      }
      if (n) logger.info("commitment anchorer resumed pending", { count: n });
    },
    sweepUnanchored(artifacts) {
      let n = 0;
      for (const stored of artifacts) {
        const id = stored.artifact.commitmentId.value;
        if (deps.store.get(id)) continue; // row exists — leave it alone
        enqueue(stored.artifact);
        n++;
      }
      if (n) logger.info("commitment anchorer swept unanchored", { count: n });
      return n;
    },
  };
}
