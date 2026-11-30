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
import { capJson, sanitizeEcho } from "./text";
import type { DispatchOutcome } from "./dispatch";
import type {
  ExecutionOutcome,
  JournalEntryView,
} from "./ports";

export interface ExecLease {
  commandId: string;
  lease: { owner: string; untilMs: number };
  done: (outcome: {
    status: "DONE" | "FAILED" | "CANCELLED";
    result?: unknown;
    lastError?: string;
  }) => Promise<JournalEntryView | null>;
  requeue: (args: {
    scheduledAtMs?: number | null;
    lastError?: string;
    incrementAttempt?: boolean;
  }) => Promise<JournalEntryView | null>;
}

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
  outcome: ExecutionOutcome | undefined;
  execError: unknown;
  isTimeout: boolean;
  timeoutMs: number;
}

/** Map the executor outcome to a journal transition + caller result. */
export async function applyOutcome(a: ApplyArgs): Promise<DispatchOutcome> {
  const { commandId, ls, lostLease, writeFailed, fail, money } = a;

  const moneyRetry = async (
    reasonCode: string,
    lastError: string,
  ): Promise<DispatchOutcome> => {
    // Money effect state unknown — retry is SAFE because the money
    // executor reconciles against the ledger before acting (R2
    // H-2). Bounded by the sweep attempt cap, then terminal.
    try {
      const landed = await ls.requeue({
        incrementAttempt: true,
        scheduledAtMs: Date.now() + a.moneyRetryBaseMs,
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
        const capped = capJson((outcome as { result?: unknown }).result ?? null);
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
          result: {
            reasonCode: sanitizeEcho(o.reasonCode, 128),
            message: sanitizeEcho(o.message),
          },
          lastError: `${sanitizeEcho(o.reasonCode, 128)}: ${sanitizeEcho(o.message)}`,
        });
        if (!landed) return lostLease();
        return {
          commandId,
          status: "FAILED",
          reasonCode: o.reasonCode,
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
        const landed = await ls.requeue({
          scheduledAtMs: at,
          lastError: sanitizeEcho(o.note ?? "", 200),
          // Each defer-wake cycle is an attempt (R2 nit): lets a
          // deferring executor bound its own loop via ctx.attempt.
          incrementAttempt: true,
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
