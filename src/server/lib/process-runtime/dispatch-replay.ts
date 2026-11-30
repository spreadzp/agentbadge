/**
 * SLICE-245-9 (EPIC-245): dispatch dedup/replay helpers — split from
 * dispatch.ts for the max-lines limit (same module).
 *
 *   replay: recorded journal row → DispatchOutcome (D-245-Q8)
 *   commandMatchesRow: same-id forgery check — the stored payload IS
 *     the original command, so a canonical compare binds every arg
 *   denied: DENIED outcome mapper
 */
import type { ExecutionCommand } from "./commands";
import { sanitizeEcho } from "./text";
import type { JournalEntryView } from "./ports";
import type { DispatchOutcome } from "./dispatch";

const reasonOf = (e: JournalEntryView, fallback = "FAILED"): string => {
  const r = e.result as { reasonCode?: unknown } | null;
  return typeof r?.reasonCode === "string" ? r.reasonCode : fallback;
};

/** Map a pre-existing journal row to the recorded outcome (D-245-Q8). */
export function replay(entry: JournalEntryView): DispatchOutcome {
  const base = { commandId: entry.commandId, replayed: true } as const;
  switch (entry.status) {
    case "DONE":
      return { ...base, status: "DONE", result: entry.result ?? undefined };
    case "FAILED":
      return {
        ...base,
        status: "FAILED",
        reasonCode: reasonOf(entry),
        message: entry.lastError ?? undefined,
      };
    case "CANCELLED":
      return {
        ...base,
        status: "DENIED",
        reasonCode: reasonOf(entry, "COMMAND_CANCELLED"),
        message: entry.lastError ?? undefined,
      };
    case "RUNNING":
      return { ...base, status: "IN_FLIGHT" };
    case "PENDING":
      return { ...base, status: "PENDING", scheduledAtMs: entry.scheduledAtMs };
  }
}

const canonical = (v: unknown): string => JSON.stringify(sortKeys(v));
const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
};

/**
 * A duplicate insert is a replay ONLY when the incoming command is
 * identical to the recorded one (245-9 audit M-2): same instance,
 * step, kind — and the stored payload IS the original command, so a
 * canonical compare catches a same-id different-args forgery.
 */
export function commandMatchesRow(
  entry: JournalEntryView,
  command: ExecutionCommand,
): boolean {
  return (
    entry.processInstanceId === command.processInstanceId &&
    entry.stepId === command.stepId &&
    entry.kind === command.kind &&
    canonical(entry.payload) === canonical(command)
  );
}

export const denied = (
  commandId: string,
  code: string,
  message: string,
): DispatchOutcome => ({
  commandId,
  status: "DENIED",
  reasonCode: code,
  message: sanitizeEcho(message),
  replayed: false,
});
