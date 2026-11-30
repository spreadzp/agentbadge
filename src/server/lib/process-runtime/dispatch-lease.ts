/**
 * SLICE-245-9 (EPIC-245): lease-bound journal writers + refusal
 * mappers — split from dispatch-outcome.ts for the max-lines limit
 * (same module; used by dispatch-claim + the exec/outcome legs).
 *
 * Every write carries the lease fence — a recovered row lands null
 * (ownership lost), never a false DONE (R2 audit C-2).
 */
import { CHECK_DENY } from "./checks";
import { sanitizeEcho } from "./text";
import type { DispatchOutcome } from "./dispatch";
import type { JournalEntryView, JournalPort } from "./ports";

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
    /** Honest deferral (R6 M-1): un-burns the pre-call marker when
     *  the executor declares no domain call happened (DEFERRED). */
    decrementEffectAttempt?: boolean;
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

/** Lease-bound journal writers + refusal mappers for a claimed row. */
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
