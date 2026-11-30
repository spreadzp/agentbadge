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
  JournalPort,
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
    incrementEffectAttempt?: boolean;
  }) => Promise<JournalEntryView | null>;
}

/**
 * Effect-attempt counter carried in the row's `result` (R4 audit M-1):
 * counts only attempts whose outcome left domain-effect state unknown
 * (money requeues, ambiguous recoveries) — check-error requeues,
 * deferrals and waits never reached the domain call and don't burn
 * the reconcile cap.
 */
export const effectAttemptsOf = (result: unknown): number =>
  typeof result === "object" &&
  result !== null &&
  typeof (result as { effectAttempts?: unknown }).effectAttempts === "number"
    ? (result as { effectAttempts: number }).effectAttempts
    : 0;

/** Lease-bound journal writers + refusal mappers for a claimed row
 *  (R2 C-2): every write carries the fence — a recovered row lands
 *  null (ownership lost), never a false DONE. */
export function makeLeaseHelpers(a: {
  commandId: string;
  journal: Pick<JournalPort, "complete" | "reschedule">;
  lease: { owner: string; untilMs: number };
}): {
  ls: ExecLease;
  lostLease: () => DispatchOutcome;
  writeFailed: () => DispatchOutcome;
  fail: (
    reasonCode: string,
    message: string,
    status?: DispatchOutcome["status"],
  ) => Promise<DispatchOutcome>;
} {
  const { commandId, journal, lease } = a;
  const ls: ExecLease = {
    commandId,
    lease,
    done: (o) => journal.complete(commandId, o, lease),
    requeue: (args) => journal.reschedule(commandId, args, lease),
  };
  const lostLease = (): DispatchOutcome => ({
    commandId,
    status: "IN_FLIGHT",
    reasonCode: CHECK_DENY.LEASE_LOST,
    message:
      "journal ownership was recovered away mid-run — the recorded row is authoritative",
    replayed: false,
  });
  const writeFailed = (): DispatchOutcome => ({
    commandId,
    status: "IN_FLIGHT",
    reasonCode: "JOURNAL_WRITE_FAILED",
    message: "journal write failed — row stays RUNNING for sweep recovery",
    replayed: false,
  });
  const fail = async (
    reasonCode: string,
    message: string,
    status: DispatchOutcome["status"] = "DENIED",
  ): Promise<DispatchOutcome> => {
    // A refused attempt never executed — journal CANCELLED, not
    // FAILED: execution failures are a different, terminal leg
    // (a DENY must not mark the instance failed).
    try {
      const landed = await ls.done({
        status: status === "FAILED" ? "FAILED" : "CANCELLED",
        result: { reasonCode, message: sanitizeEcho(message) },
        lastError: `${sanitizeEcho(reasonCode)}: ${sanitizeEcho(message)}`,
      });
      if (!landed) return lostLease();
    } catch {
      return writeFailed();
    }
    return { commandId, status, reasonCode, message: sanitizeEcho(message), replayed: false };
  };
  return { ls, lostLease, writeFailed, fail };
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
  /** Money effect-attempt cap (R3 H-2, R4 M-1): past this, retry →
   *  NEEDS_RECONCILE. Counts only executor-bound attempts — infra
   *  requeues don't burn it. */
  moneyMaxAttempts: number;
  /** Effect attempts BEFORE this execution — the cap check lives
   *  here so a requeue path can't outrun the pre-executor guard. */
  effectAttempts: number;
  now: () => number;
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
    // Attempt cap (R3 H-2, R4 M-1): a money step whose effect state
    // stays unknown past the cap must NOT keep retrying the domain
    // call — it may already have committed. THIS attempt is also
    // effect-ambiguous, so the inclusive count is +1. Land FAILED
    // NEEDS_RECONCILE and let reconcile decide (reconcile-first on
    // the executor side).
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
        incrementEffectAttempt: true,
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
