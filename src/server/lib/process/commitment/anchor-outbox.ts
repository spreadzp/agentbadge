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
import { anchorCommitment, commitmentMemoId } from "./anchor";
import type { CommitmentAnchorRecord, CommitmentAnchorStatus, CommitmentAnchorStore } from "./anchor-store";
import type { StateTransitionCommitment } from "./artifact";
import { artifactIntegrityIssues } from "./integrity";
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
  /** Expected EIP-712 signer + chain — enables the signature leg of
   *  the pre-send integrity gate (237-10 H-4). Omit for hash/id-only. */
  expectedSigner?: string;
  chainId?: number;
  /** 237-6 hook — fires after a confirmed anchor so the projection can
   *  refresh anchorStatus. Identity notification; a consumer failure
   *  does not un-anchor the tx (structurally enforced — C-2). */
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
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const retries = deps.retries ?? COMMITMENT_ANCHOR_MAX_ATTEMPTS;
  const backoffMs = deps.backoffMs ?? 5_000;
  /** H-6 in-flight map — concurrent triggers coalesce onto one send. */
  const inflight = new Map<string, Promise<void>>();

  const doAttempt = async (
    commitmentId: string,
    artifact: StateTransitionCommitment,
  ) => {
    const rec = deps.store.get(commitmentId);
    if (!rec || rec.status === "anchored") return;

    // C-2 heal: row already carries a confirmed tx — finish the
    // record, never resend (covers pre-fix pending+txHash rows).
    if (rec.txHash && rec.blockNumber) {
      deps.store.patch(commitmentId, {
        status: "anchored",
        lastError: undefined,
      });
      return;
    }

    // H-4 pre-send gate — never spend gas on a tampered artifact or a
    // hash the row doesn't attest. Deterministic → failed_final
    // (retrying cannot fix content).
    const integrity = artifactIntegrityIssues(artifact, {
      expectedSigner: deps.expectedSigner,
      chainId: deps.chainId,
    });
    if (rec.artifactHash !== artifact.artifactHash.value) {
      integrity.push(
        `anchor row hash ${rec.artifactHash} ≠ artifact ${artifact.artifactHash.value}`,
      );
    }
    if (integrity.length > 0) {
      logger.error("commitment anchor refused: artifact integrity", {
        commitmentId,
        issues: integrity,
      });
      deps.store.patch(commitmentId, {
        status: "failed_final",
        lastError: `artifact integrity: ${integrity.join("; ")}`,
      });
      return;
    }

    // 1. the send — the ONLY step whose failure reschedules.
    let sendRes: { txHash: Hex; blockNumber: bigint };
    try {
      sendRes = await anchorCommitment(
        artifact,
        {
          memo: deps.memo,
          selfAddress: deps.selfAddress,
          send: deps.send,
        },
        deps.target,
      );
    } catch (e) {
      const fresh = deps.store.get(commitmentId) ?? rec; // post-await re-read
      const attempts = fresh.attempts + 1;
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
      return;
    }

    // 2. confirmed onchain — the record write is NOT reschedulable.
    //    A lost row is reconstructed via put; a still-failing store
    //    surfaces loudly — never a resend.
    const anchored: CommitmentAnchorRecord = {
      ...rec,
      status: "anchored",
      attempts: rec.attempts + 1,
      txHash: sendRes.txHash,
      blockNumber: sendRes.blockNumber.toString(),
      lastError: undefined,
    };
    try {
      deps.store.put(anchored); // upsert — also heals a row lost mid-send
    } catch (e) {
      logger.error(
        "anchor confirmed onchain but record write failed — manual repair required",
        {
          commitmentId,
          txHash: sendRes.txHash,
          blockNumber: anchored.blockNumber,
          err: e instanceof Error ? e.message : String(e),
        },
      );
      return;
    }
    logger.info("commitment anchored", {
      commitmentId,
      txHash: sendRes.txHash,
    });

    // 3. consumer notification — isolated: a projector failure cannot
    //    un-anchor, resend, or corrupt the record (C-2).
    try {
      const updated = deps.store.get(commitmentId);
      if (updated) {
        await Promise.resolve(deps.onAnchored?.(updated));
      }
    } catch (e) {
      logger.warn("commitment anchor consumer failed", {
        commitmentId,
        err: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const attempt = (
    commitmentId: string,
    artifact: StateTransitionCommitment,
  ): Promise<void> => {
    const running = inflight.get(commitmentId);
    if (running) return running; // H-6: coalesce concurrent triggers
    const p = doAttempt(commitmentId, artifact).finally(() => {
      if (inflight.get(commitmentId) === p) inflight.delete(commitmentId);
    });
    inflight.set(commitmentId, p);
    return p;
  };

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
    schedule(() => void attempt(commitmentId, artifact), 0);
  };

  return {
    enqueue,
    async retry(commitmentId) {
      // H-6: an in-flight attempt owns this row — wait it out first.
      const running = inflight.get(commitmentId);
      if (running) await running.catch(() => {});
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
        // M-2: keep remaining budget — resetting to zero on every
        // restart let crash-loops never reach failed_final.
        schedule(() => void attempt(rec.commitmentId, stored.artifact), 0);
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
