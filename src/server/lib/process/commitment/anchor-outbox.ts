/**
 * SLICE-237-5: commitment anchor outbox — the async PENDING →
 * ANCHORED / FAILED_FINAL cycle (D-235-28, D-237-Q3).
 *
 *   enqueue (same call as createCommitment — the "one transaction"
 *   boundary for file stores) → scheduled attempt → anchorCommitment
 *   send seam → confirmed receipt → ANCHORED + txHash; failure →
 *   attempts++ with exponential backoff (base * 2^(attempt-1)); after
 *   N=8 → terminal FAILED_FINAL, reanimated ONLY by the manual
 *   retry() (scripts/process-anchor-retry.ts) — never endless PENDING,
 *   never a compensating commitment.
 *
 * Finality policy is inherited from the shared SendAnchorFn seam:
 * mkEoaSend resolves only after waitForTransactionReceipt reports
 * status "success" — the same confirmation rule as EaaS anchors
 * (slice Landmine: same confs policy, no looser rule here).
 *
 * Cloned from eaas/anchor.ts createAnchorer; keyed by commitmentId
 * (the Q5 content key) instead of verdictId.
 */
import type { Hex } from "viem";
import { logger } from "@agentbadge/passport/logger";
import type { SendAnchorFn } from "../../eaas/anchor";
import { anchorCommitment, commitmentMemoId } from "./anchor";
import type { CommitmentAnchorRecord, CommitmentAnchorStatus, CommitmentAnchorStore } from "./anchor-store";
import type { StateTransitionCommitment } from "./artifact";
import type { StoredCommitment } from "./store";

/** D-237-Q3 — total attempts before FAILED_FINAL. */
export const COMMITMENT_ANCHOR_MAX_ATTEMPTS = 8;

export interface CommitmentAnchorerDeps {
  store: CommitmentAnchorStore;
  /** Commitment store — resumePending/retry reload the artifact body
   *  (anchor rows hold only ids+hashes; the memo target/hash re-derive). */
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
  /** 237-6 hook — fires after a confirmed anchor so the projection can
   *  refresh anchorStatus. Identity notification; a consumer failure
   *  does not un-anchor the tx. */
  onAnchored?: (rec: CommitmentAnchorRecord) => void;
}

export interface CommitmentAnchorer {
  /** First-write-wins — creates the PENDING row + schedules the first
   *  attempt; a repeat enqueue of the same commitment is a no-op
   *  (record-level idempotency — double sends can't happen). */
  enqueue(artifact: StateTransitionCommitment): void;
  /** Manual reanimate (D-237-Q3 script) — resets a pending/failed_final
   *  row's budget and runs ONE attempt inline; further failures keep
   *  it pending for the scheduled backoff chain / next resume. */
  retry(commitmentId: string): Promise<{
    ok: boolean;
    status?: CommitmentAnchorStatus;
    txHash?: Hex;
    error?: string;
  }>;
  /** Re-attempt unfinished PENDING rows after a restart — failed_final
   *  is terminal and never auto-resumed (Q3 manual-only). */
  resumePending(): void;
}

export function createCommitmentAnchorer(
  deps: CommitmentAnchorerDeps,
): CommitmentAnchorer {
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const retries = deps.retries ?? COMMITMENT_ANCHOR_MAX_ATTEMPTS;
  const backoffMs = deps.backoffMs ?? 5_000;

  const attempt = async (
    commitmentId: string,
    artifact: StateTransitionCommitment,
  ) => {
    const rec = deps.store.get(commitmentId);
    if (!rec || rec.status === "anchored") return;
    try {
      const { txHash, blockNumber } = await anchorCommitment(
        artifact,
        {
          memo: deps.memo,
          selfAddress: deps.selfAddress,
          send: deps.send,
        },
        deps.target,
      );
      deps.store.patch(commitmentId, {
        status: "anchored",
        txHash,
        blockNumber: blockNumber.toString(),
        lastError: undefined,
      });
      logger.info("commitment anchored", { commitmentId, txHash });
      deps.onAnchored?.(deps.store.get(commitmentId)!);
    } catch (e) {
      const attempts = rec.attempts + 1;
      const msg = e instanceof Error ? e.message : String(e);
      logger.warn("commitment anchor attempt failed", {
        commitmentId,
        attempts,
        err: msg,
      });
      deps.store.patch(commitmentId, {
        attempts,
        lastError: msg,
        // D-237-Q3: terminal after N attempts — never endless pending.
        status: attempts >= retries ? "failed_final" : "pending",
      });
      if (attempts < retries) {
        schedule(
          () => void attempt(commitmentId, artifact),
          backoffMs * 2 ** (attempts - 1),
        );
      }
    }
  };

  return {
    enqueue(artifact) {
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
      schedule(() => void attempt(commitmentId, artifact), 0);
    },
    async retry(commitmentId) {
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
      await attempt(commitmentId, stored.artifact);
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
        deps.store.patch(rec.commitmentId, { attempts: 0 });
        schedule(() => void attempt(rec.commitmentId, stored.artifact), 0);
        n++;
      }
      if (n) logger.info("commitment anchorer resumed pending", { count: n });
    },
  };
}
