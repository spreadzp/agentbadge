/**
 * SLICE-245-9 (EPIC-245): post-executor journal mapping — split from
 * dispatch-exec.ts for the max-lines limit (same module).
 *
 * R2 audit H-2: every journal write after the executor ran is inside
 * a catch — a store failure leaves the row RUNNING (lease expiry →
 * sweeper recovery → reconcile-first executor), and a malformed
 * executor outcome never strands it either. Money steps reschedule
 * on timeout/unknown outcome because the orphaned call may still
 * commit; the re-run reconciles against the ledger first.
 */
import { CHECK_DENY } from "./checks";
import { clearOrphanLive, markOrphanLive } from "./orphans";
import { capJson, sanitizeEcho } from "./text";
import type { DispatchOutcome } from "./dispatch";
import type { ExecLease } from "./dispatch-lease";
import type { ExecutionOutcome } from "./ports";

// Split for the max-lines limit — dispatch-lease.ts holds
// ExecLease/makeLeaseHelpers/effectAttemptsOf; re-export keeps the
// import surface unchanged (dispatch-claim, dispatch-exec).
export {
  effectAttemptsOf,
  makeLeaseHelpers,
  type ExecLease,
} from "./dispatch-lease";

export interface ApplyArgs {
  commandId: string;
  ls: ExecLease;
  lostLease: () => DispatchOutcome;
  writeFailed: () => DispatchOutcome;
  fail: (
    reasonCode: string,
    message: string,
    status?: DispatchOutcome["status"],
  ) => Promise<DispatchOutcome>;
  money: boolean;
  moneyRetryBaseMs: number;
  /** Money effect-attempt cap (R3 H-2, R4 M-1): past this, retry →
   *  NEEDS_RECONCILE. Counts only executor-bound attempts — infra
   *  requeues don't burn it. */
  moneyMaxAttempts: number;
  /** Effect attempts BEFORE this execution — the cap check lives
   *  here so a requeue path can't outrun the pre-executor guard. */
  effectAttempts: number;
  /** Claimed row attempt — bounds money defer loops (R5 M-4). */
  attempt: number;
  /** Money orphan key (R5 H-5): set on money rows — a resolved
   *  outcome clears the mark; a timeout leaves it standing. */
  orphanKey?: { pid: string; stepId: string };
  /** Retry attribution (R5 M-1): merged into the row's result so
   *  a RetryStep row records which command + wallet actually ran. */
  resultAnnotations?: Record<string, unknown>;
  now: () => number;
  outcome: ExecutionOutcome | undefined;
  execError: unknown;
  isTimeout: boolean;
  timeoutMs: number;
}

/** Money defer-loop cap (R5 M-4): an executor may DEFER — but a
 *  money step deferring forever is an unbounded wait on live funds.
 *  Past the cap the row lands FAILED LEDGER_UNAVAILABLE. */
const MONEY_DEFER_MAX = 12;

/** Merge retry-attribution annotations into a row result (R5 M-1). */
const annotate = (
  result: unknown,
  annotations: Record<string, unknown> | undefined,
): unknown => {
  if (!annotations) return result;
  const base =
    typeof result === "object" && result !== null && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : { value: result };
  return { ...base, ...annotations };
};

/** Map the executor outcome to a journal transition + caller result. */
export async function applyOutcome(a: ApplyArgs): Promise<DispatchOutcome> {
  const { commandId, ls, lostLease, writeFailed, fail, money } = a;

  // Orphan bookkeeping (R5 H-5, R6 M-5): the attempt was marked live
  // at executor entry. Any resolved outcome — or a non-timeout throw —
  // means the call is dead; only a timeout leaves the mark standing
  // (the domain call may still commit). On timeout the grace
  // re-stamps from ABANDONMENT — the entry stamp could expire mid-call
  // when executorTimeoutMs nears the grace window.
  if (a.orphanKey) {
    if (a.isTimeout) {
      markOrphanLive(a.orphanKey.pid, a.orphanKey.stepId, a.now());
    } else {
      clearOrphanLive(a.orphanKey.pid, a.orphanKey.stepId);
    }
  }

  const moneyRetry = async (
    reasonCode: string,
    lastError: string,
  ): Promise<DispatchOutcome> => {
    // Attempt cap (R3 H-2, R4 M-1): a money step whose effect state
    // stays unknown past the cap must NOT keep retrying the domain
    // call — it may already have committed. THIS attempt is also
    // effect-ambiguous, so the inclusive count is +1. Land FAILED
    // NEEDS_RECONCILE and let reconcile decide (reconcile-first on
    // the executor side). The counter itself was already bumped by
    // the pre-executor markEffectBound write (R5 M-5) — requeue no
    // longer increments it.
    if (a.effectAttempts + 1 >= a.moneyMaxAttempts) {
      return fail(
        "NEEDS_RECONCILE",
        `money step reached ${a.moneyMaxAttempts} effect attempts with unknown effect state`,
        "FAILED",
      );
    }
    // Money effect state unknown — retry is SAFE because the money
    // executor reconciles against the ledger before acting (R2
    // H-2). Bounded by the effect-attempt cap, then terminal.
    try {
      const landed = await ls.requeue({
        incrementAttempt: true,
        scheduledAtMs: a.now() + a.moneyRetryBaseMs,
        lastError,
      });
      if (!landed) return lostLease();
    } catch {
      return writeFailed();
    }
    return {
      commandId,
      status: "PENDING",
      reasonCode,
      replayed: false,
    };
  };

  if (a.execError !== undefined) {
    const msg = sanitizeEcho(
      a.isTimeout
        ? `executor exceeded ${a.timeoutMs}ms`
        : a.execError instanceof Error
          ? a.execError.message
          : String(a.execError),
    );
    // Timeout on a money step: the orphaned call may still commit —
    // retry (reconcile-first), never assume failure (R2 H-2/M-4).
    if (money && a.isTimeout) {
      return moneyRetry(CHECK_DENY.EXECUTOR_TIMEOUT, `EXECUTOR_TIMEOUT: ${msg}`);
    }
    return fail(
      a.isTimeout ? CHECK_DENY.EXECUTOR_TIMEOUT : CHECK_DENY.EXECUTOR_ERROR,
      msg,
      "FAILED",
    );
  }

  // A malformed executor outcome is an executor bug — the effect
  // state is unknown. Money: retry (reconcile-first). Otherwise a
  // bounded terminal FAILED.
  const outcomeStatus =
    a.outcome && typeof a.outcome === "object" ? a.outcome.status : undefined;
  const outcome = a.outcome as
    | Extract<ExecutionOutcome, { status: "DONE" }>
    | Extract<ExecutionOutcome, { status: "REJECTED" }>
    | Extract<ExecutionOutcome, { status: "FAILED" }>
    | Extract<ExecutionOutcome, { status: "DEFERRED" }>;

  try {
    switch (outcomeStatus) {
      case "DONE": {
        const capped = annotate(
          capJson((outcome as { result?: unknown }).result ?? null),
          a.resultAnnotations,
        );
        const landed = await ls.done({
          status: "DONE",
          result: capped,
        });
        if (!landed) return lostLease();
        return {
          commandId,
          status: "DONE",
          result: capped,
          replayed: false,
        };
      }
      case "REJECTED": {
        // Executor-side boundary refusal — a denial leg, never a
        // failure mark on the step (245-9 audit H-3).
        const o = outcome as Extract<ExecutionOutcome, { status: "REJECTED" }>;
        return fail(sanitizeEcho(o.reasonCode, 128), o.message);
      }
      case "FAILED": {
        const o = outcome as Extract<ExecutionOutcome, { status: "FAILED" }>;
        const landed = await ls.done({
          status: "FAILED",
          result: annotate(
            {
              reasonCode: sanitizeEcho(o.reasonCode, 128),
              message: sanitizeEcho(o.message),
              ...(o.needsReconcile ? { needsReconcile: true } : {}),
            },
            a.resultAnnotations,
          ),
          lastError: `${sanitizeEcho(o.reasonCode, 128)}: ${sanitizeEcho(o.message)}`,
        });
        if (!landed) return lostLease();
        return {
          commandId,
          status: "FAILED",
          // Executor-controlled echo (R4 audit M-6): sanitize the
          // reasonCode on the outcome surface too, not just in
          // result/lastError.
          reasonCode: sanitizeEcho(o.reasonCode, 128),
          message: sanitizeEcho(o.message),
          replayed: false,
        };
      }
      case "DEFERRED": {
        const o = outcome as Extract<ExecutionOutcome, { status: "DEFERRED" }>;
        const at = Date.parse(o.scheduledAt);
        if (Number.isNaN(at)) {
          // An executor that can't produce a wake time is buggy —
          // terminal FAILED, never a silently-due-now defer (R2 nit).
          return fail(
            "DEFER_INVALID",
            "executor returned an unparseable scheduledAt",
            "FAILED",
          );
        }
        // Money defer cap (R5 M-4): a money step deferring forever
        // parks live funds unboundedly — past the cap the row lands
        // FAILED LEDGER_UNAVAILABLE for reconcile to pick up.
        if (money && a.attempt >= MONEY_DEFER_MAX) {
          return fail(
            "LEDGER_UNAVAILABLE",
            `money step deferred ${a.attempt} times — treating as ledger-unavailable`,
            "FAILED",
          );
        }
        const landed = await ls.requeue({
          scheduledAtMs: at,
          lastError: sanitizeEcho(o.note ?? "", 200),
          // Each defer-wake cycle is an attempt (R2 nit): lets a
          // deferring executor bound its own loop via ctx.attempt.
          incrementAttempt: true,
          // Honest deferral (R6 M-1): DEFERRED is the executor's
          // contract for "no domain call happened" — the pre-call
          // markEffectBound bump un-burns so a ledger-read outage
          // can't exhaust the money-attempt cap without ever
          // touching the domain. Only money rows carry the mark.
          decrementEffectAttempt: money,
        });
        if (!landed) return lostLease();
        return {
          commandId,
          status: "PENDING",
          scheduledAtMs: at,
          replayed: false,
        };
      }
      default:
        if (money) {
          return moneyRetry(
            "EXECUTOR_OUTCOME_INVALID",
            `executor returned malformed outcome ${String(outcomeStatus)}`,
          );
        }
        return fail(
          "EXECUTOR_OUTCOME_INVALID",
          `executor returned malformed outcome ${String(outcomeStatus)}`,
          "FAILED",
        );
    }
  } catch {
    return writeFailed();
  }
}
