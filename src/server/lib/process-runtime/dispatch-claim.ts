/**
 * SLICE-245-9 (EPIC-245): the claim+verify preamble of the execution
 * leg — split from dispatch-exec.ts for the max-lines limit (same
 * module; dispatch.ts holds entries, dispatch-outcome.ts the
 * post-executor mapping).
 *
 *   fenced claim → column match → journal-truth parse
 *
 * R4 audit M-4: the row's stored payload is the command of record —
 * dispatch/dispatchSystem just inserted it so stored === caller's
 * command; a resumeCommand caller forging same-id args can never
 * swap the executed command. A corrupt row is terminal CANCELLED,
 * never an executor call.
 */
import { parseExecutionCommand, type ExecutionCommand } from "./commands";
import { CHECK_DENY } from "./checks";
import type { DispatchOutcome } from "./dispatch";
import { makeLeaseHelpers } from "./dispatch-outcome";
import { commandMatchesRow } from "./dispatch-replay";
import type { JournalEntryView, JournalPort } from "./ports";

export interface ClaimedWork {
  claimed: JournalEntryView;
  /** The STORED command — always execute this, never caller args. */
  command: ExecutionCommand;
  ls: ReturnType<typeof makeLeaseHelpers>["ls"];
  lostLease: () => DispatchOutcome;
  writeFailed: () => DispatchOutcome;
  fail: ReturnType<typeof makeLeaseHelpers>["fail"];
}

/** claim → verify → journal-truth. null outcome = proceed; a
 *  DispatchOutcome means the leg already resolved (IN_FLIGHT /
 *  fail result) and the caller returns it verbatim. */
export async function claimCommandRow(a: {
  command: ExecutionCommand;
  journal: JournalPort;
  lease: { owner: string; untilMs: number };
  now: () => number;
}): Promise<ClaimedWork | { outcome: DispatchOutcome }> {
  const { command, journal, lease, now } = a;
  const { ls, lostLease, writeFailed, fail } = makeLeaseHelpers({
    commandId: command.commandId,
    journal,
    lease,
  });
  let claimed: JournalEntryView | null = null;
  try {
    claimed = await journal.claim(command.commandId, lease);
  } catch {
    // Store read threw — the row stays PENDING (claim failed);
    // the sweep legs recover it. Honest state, no strand (R2 M-3).
    return {
      outcome: {
        commandId: command.commandId,
        status: "IN_FLIGHT",
        replayed: false,
      },
    };
  }
  if (!claimed) {
    // A sweeper or a racing dispatch holds the row — honest state.
    return {
      outcome: {
        commandId: command.commandId,
        status: "IN_FLIGHT",
        replayed: false,
      },
    };
  }
  // The journal payload is the command of record (R4 audit M-4).
  // Verify the ROW is internally consistent first (R5 M-9): an
  // unparseable payload, or one whose stored command disagrees with
  // its own row columns, is corrupt — terminal, never an executor
  // call. Requeuing it would poison the pending-queue head forever:
  // the sweeper re-derives the same mismatching command every pass.
  const stored = parseExecutionCommand(claimed.payload);
  if (
    !stored.ok ||
    stored.command.processInstanceId !== claimed.processInstanceId ||
    stored.command.stepId !== claimed.stepId ||
    stored.command.kind !== claimed.kind
  ) {
    const outcome = await fail(
      CHECK_DENY.COMMAND_ROW_MISMATCH,
      `journal row ${command.commandId} holds an inconsistent command`,
    );
    return { outcome };
  }
  // The caller's command must BE the stored command (R3 H-3): a
  // resumeCommand caller forging same-id args can never swap the
  // executed command — we run the STORED one. The row itself is
  // honest (it parses and agrees with its columns), so release the
  // lease cleanly and let the sweeper claim it — the CALLER is the
  // one denied (R5 M-9: was IN_FLIGHT, which read as "still
  // running" to a forger probing the endpoint).
  if (!commandMatchesRow(claimed, command)) {
    try {
      await ls.requeue({
        scheduledAtMs: now(),
        lastError: CHECK_DENY.COMMAND_ROW_MISMATCH,
      });
    } catch {
      // Best-effort release — lease expiry recovers it either way.
    }
    return {
      outcome: {
        commandId: command.commandId,
        status: "DENIED",
        reasonCode: CHECK_DENY.COMMAND_ROW_MISMATCH,
        message: "command does not match the journalled row",
        replayed: false,
      },
    };
  }
  return {
    claimed,
    command: stored.command,
    ls,
    lostLease,
    writeFailed,
    fail,
  };
}
