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
import { matchActor, ownership } from "./checks-actors";
import {
  CHECK_DENY,
  type CheckContext,
  type CheckResult,
} from "./checks-legs";
import { sanitizeEcho } from "./text";
import type { ProcessInstance } from "./instance";
import type { JournalEntryView } from "./ports";
import type { RuntimeProcessStep } from "./types";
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
  // R4 audit M-6: the commandId is caller-controlled echo — bound +
  // sanitize it like every other reflected field (control chars, len).
  commandId: sanitizeEcho(commandId, 256),
  status: "DENIED",
  reasonCode: code,
  message: sanitizeEcho(message),
  replayed: false,
});

/**
 * Pre-insert authorization (R4 audit H-2): an actor that could never
 * pass the post-insert ownership/cancel-authority leg is denied
 * BEFORE journal.insert — denied rows for foreign pids never exist,
 * so they can't flood the history window into HISTORY_TRUNCATED.
 * The post-insert checks still run the same verdict (TOCTOU between
 * the two lookups is possible; the journalled row is the honest one).
 *
 * Lookup INFRA errors degrade, not deny: the gate is a bloat shield,
 * while the authoritative check is the post-insert leg — a row
 * admitted during an identity-store outage is re-checked under the
 * lock before it can ever execute. Denying on infra error would
 * wedge retries; executing without re-check would be fail-open.
 */
export async function preInsertAuthorize(
  command: ExecutionCommand,
  instance: ProcessInstance,
  ctx: Pick<
    CheckContext,
    | "expectedActor"
    | "allowUnconstrainedActor"
    | "moneyStepPrefixes"
    | "runtimeChainId"
  >,
  step?: RuntimeProcessStep,
): Promise<DispatchOutcome | null> {
  const denyOf = (own: { denied: CheckResult }): DispatchOutcome | null =>
    own.denied.allowed === false
      ? denied(command.commandId, own.denied.reasonCode, own.denied.message)
      : null;
  if (command.kind === "CancelProcess") {
    // Same authority model as the post-insert cancel leg: the recorded
    // initiator is the owner; without one the lookup decides.
    if (instance.initiator) {
      const m = matchActor(
        instance.initiator,
        command.actorRef,
        ctx.runtimeChainId,
      );
      return m.ok
        ? null
        : denied(
            command.commandId,
            CHECK_DENY.CANCEL_NOT_AUTHORIZED,
            "only the initiator may cancel this process",
          );
    }
    if (!ctx.expectedActor) {
      return ctx.allowUnconstrainedActor
        ? null
        : denied(
            command.commandId,
            CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
            "no cancel authority configured (no initiator, no lookup)",
          );
    }
    const own = await ownership(command, ctx, undefined, instance).catch(
      () => null,
    );
    return own && "denied" in own ? denyOf(own) : null;
  }
  if (!ctx.expectedActor) {
    return ctx.allowUnconstrainedActor
      ? null
      : denied(
          command.commandId,
          CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
          "no expectedActor lookup configured for a domain command",
        );
  }
  const own = await ownership(command, ctx, step, instance).catch(() => null);
  return own && "denied" in own ? denyOf(own) : null;
}
