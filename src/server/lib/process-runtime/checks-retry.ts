/**
 * SLICE-245-9 (EPIC-245): retry-source resolution — split from
 * checks-actors.ts for the max-lines limit (same module; retryActorLeg
 * lives in checks-actors.ts and imports this).
 */
import type { ExecutionCommand } from "./commands";
import { isSystemKind, parseExecutionCommand } from "./commands";
import type { JournalEntryView } from "./ports";
import { CHECK_DENY, deny, type CheckResult } from "./checks-legs";

/** Max retryOf links followed to the root source (R5 H-2). */
const RETRY_CHAIN_MAX = 8;

/**
 * Resolve the retry source (R5 H-2/M-1): the operator-asserted
 * `retryOf` names the FAILED row the retry targets; its stored
 * command may itself be a RetryStep envelope (a retry that failed) —
 * follow the chain to the root non-system command, verifying at
 * every hop that the row's columns, its stored payload, and the
 * retry target all agree. A corrupt row, a dead-end chain, or a
 * source that names another pid/step is refused — the executor must
 * never run a payload that isn't the original domain command.
 */
export function resolveRetrySource(
  command: ExecutionCommand,
  history: JournalEntryView[],
): { denied: CheckResult } | { command: ExecutionCommand } {
  const malformed = (msg: string): { denied: CheckResult } => ({
    denied: deny(CHECK_DENY.RETRY_SOURCE_MALFORMED, msg),
  });
  const retryOf = (command.payload as { retryOf?: unknown }).retryOf;
  let row =
    retryOf !== undefined
      ? history.find((h) => h.commandId === String(retryOf))
      : [...history]
          .reverse()
          .find((h) => h.stepId === command.stepId && h.status === "FAILED");
  if (!row) {
    return malformed(
      `retryOf ${String(retryOf)} not found in the step history — cannot re-derive the source command`,
    );
  }
  for (let hops = 0; ; hops++) {
    if (hops > RETRY_CHAIN_MAX) {
      return malformed(`retryOf chain exceeds ${RETRY_CHAIN_MAX} hops`);
    }
    if (
      row.processInstanceId !== command.processInstanceId ||
      row.stepId !== command.stepId ||
      row.status !== "FAILED"
    ) {
      return malformed(
        `retry source ${row.commandId} is not a FAILED row on this step`,
      );
    }
    const parsed = parseExecutionCommand(row.payload);
    if (!parsed.ok) {
      return malformed(
        `retry source ${row.commandId} holds an unparseable command payload`,
      );
    }
    const c = parsed.command;
    // Stored payload must agree with its own row columns (R5 M-1) —
    // a corrupt row that names another pid/step/commandId is never
    // a valid retry source.
    if (
      c.commandId !== row.commandId ||
      c.processInstanceId !== row.processInstanceId ||
      c.stepId !== row.stepId ||
      c.kind !== row.kind
    ) {
      return malformed(
        `retry source ${row.commandId} disagrees with its journal row columns`,
      );
    }
    if (!isSystemKind(c.kind)) return { command: c };
    // A non-retry system kind with no retryOf link IS the root — a
    // failed TimeoutStep/WakeStep retries as itself, as SYSTEM
    // (R6 M-3: refusing here made system commands un-retryable).
    if (c.kind !== "RetryStep") return { command: c };
    // The source is a retry envelope (a failed retry) — follow its
    // retryOf to the root command.
    const next = (c.payload as { retryOf?: unknown }).retryOf;
    if (typeof next !== "string") {
      return malformed(
        `retry source ${row.commandId} is a system envelope without a retryOf link`,
      );
    }
    const nextRow = history.find((h) => h.commandId === next);
    if (!nextRow) {
      return malformed(
        `retryOf link ${next} not found in the step history`,
      );
    }
    row = nextRow;
  }
}
