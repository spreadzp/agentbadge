/**
 * 237-10: the anchor-attempt engine — split from anchor-outbox.ts
 * (300-line limit). Owns the in-flight coalescing map (H-6), the
 * timer-chain generation guard (F-19), the heal paths (C-2, F-4), the
 * pre-send integrity gate (H-4/F-3), the retryable send split (C-2),
 * and the fire-and-forget consumer notification (F-10/F-11). The
 * send is the ONLY step whose failure reschedules.
 */
import type { Hex } from "viem";
import { logger } from "@agentbadge/passport/logger";
import { anchorCommitment } from "./anchor";
import type { CommitmentAnchorerDeps } from "./anchor-outbox";
import type { CommitmentAnchorRecord } from "./anchor-store";
import type { StateTransitionCommitment } from "./artifact";
import { artifactIntegrityIssues } from "./integrity";

export interface AttemptEngine {
  /** Coalesced attempt — concurrent triggers share one in-flight send. */
  attempt(
    commitmentId: string,
    artifact: StateTransitionCommitment,
  ): Promise<void>;
  /** Arm a generation-guarded timer → attempt. */
  armTimer(
    commitmentId: string,
    artifact: StateTransitionCommitment,
    ms: number,
  ): void;
  /** Invalidate timers armed by the current chain (retry() pre-empt). */
  invalidate(commitmentId: string): void;
}

export function createAttemptEngine(
  deps: CommitmentAnchorerDeps,
): AttemptEngine {
  const schedule =
    deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const retries = deps.retries ?? 8; // COMMITMENT_ANCHOR_MAX_ATTEMPTS
  const backoffMs = deps.backoffMs ?? 5_000;
  /** H-6 in-flight map — concurrent triggers coalesce onto one send. */
  const inflight = new Map<string, Promise<void>>();
  /** F-19: timers armed by an older chain no-op — retry() can't stack
   *  a second timer chain that accrues attempts twice. */
  const chainGen = new Map<string, number>();

  const armTimer = (
    commitmentId: string,
    artifact: StateTransitionCommitment,
    ms: number,
  ) => {
    const gen = (chainGen.get(commitmentId) ?? 0) + 1;
    chainGen.set(commitmentId, gen);
    schedule(
      () =>
        void (chainGen.get(commitmentId) === gen &&
          attempt(commitmentId, artifact).catch((e) =>
            logger.error("commitment anchor attempt crashed", {
              commitmentId,
              err: e instanceof Error ? e.message : String(e),
            }),
          )),
      ms,
    );
  };

  /** F-10/F-11: consumer notification — fired (never awaited) for the
   *  send-confirm AND the heal path so the projection always learns. */
  const notify = (commitmentId: string) => {
    const updated = deps.store.get(commitmentId);
    if (!updated) return;
    Promise.resolve(deps.onAnchored?.(updated)).catch((e) =>
      logger.warn("commitment anchor consumer failed", {
        commitmentId,
        err: e instanceof Error ? e.message : String(e),
      }),
    );
  };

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
      notify(commitmentId);
      return;
    }

    // F-4: a retry consults the chain first — a confirmed anchor whose
    // record write failed heals instead of duplicating the memo.
    if (rec.attempts > 0 && deps.findAnchor) {
      try {
        const hit = await deps.findAnchor(rec.memoId);
        if (
          hit &&
          hit.memoData.toLowerCase() === rec.artifactHash.toLowerCase()
        ) {
          deps.store.patch(commitmentId, {
            status: "anchored",
            txHash: hit.txHash,
            blockNumber: hit.blockNumber.toString(),
            lastError: undefined,
          });
          logger.info("commitment anchor healed from chain", {
            commitmentId,
            txHash: hit.txHash,
          });
          notify(commitmentId);
          return;
        }
      } catch {
        /* lookup down → fall through to the send path */
      }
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
      try {
        deps.store.patch(commitmentId, {
          attempts,
          lastError: msg,
          // D-237-Q3: terminal after N attempts — never endless pending.
          status: attempts >= retries ? "failed_final" : "pending",
        });
      } catch (pe) {
        logger.error(
          "commitment anchor failure write failed — chain stopped",
          {
            commitmentId,
            err: pe instanceof Error ? pe.message : String(pe),
          },
        );
        return; // F-7: loud stop — never reschedule on a broken store
      }
      if (attempts < retries) {
        // F-9: free the in-flight slot BEFORE arming the next timer so
        // a synchronous/microtask scheduler can't swallow the retry.
        inflight.delete(commitmentId);
        armTimer(commitmentId, artifact, backoffMs * 2 ** (attempts - 1));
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

    // 3. consumer notification — fired, never awaited (F-11: a hung
    //    consumer can't stall this flight or a later retry()).
    notify(commitmentId);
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

  return {
    attempt,
    armTimer,
    invalidate(commitmentId) {
      chainGen.set(commitmentId, (chainGen.get(commitmentId) ?? 0) + 1);
    },
  };
}
