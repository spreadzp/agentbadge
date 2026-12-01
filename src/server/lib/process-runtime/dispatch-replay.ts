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
  stepStateLeg,
  type CheckContext,
  type CheckResult,
} from "./checks-legs";
import { PROCESS_HISTORY_CAP, type ProcessInstance } from "./instance";
import { sanitizeEcho } from "./text";
import { canonicalJson } from "./workflows/registry";
import type { JournalEntryView } from "./ports";
import type { RuntimeWorkflowDefinition } from "./types";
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

/**
 * A duplicate insert is a replay ONLY when the incoming command is
 * identical to the recorded one (245-9 audit M-2): same instance,
 * step, kind — the stored payload IS the original command, so a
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
    canonicalJson(entry.payload) === canonicalJson(command)
  );
}

export const denied = (
  commandId: string,
  code: string,
  message: string,
): DispatchOutcome => ({
  // R4 M-6: caller-controlled echo — bound + sanitize like every field.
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
 * The post-insert checks still run the same verdict.
 *
 * Lookup INFRA errors degrade, not deny: the gate is a bloat shield,
 * the authoritative check is the post-insert leg — denying on infra
 * error would wedge retries; skipping re-check would be fail-open.
 */
export async function preInsertAuthorize(
  command: ExecutionCommand,
  instance: ProcessInstance,
  ctx: Pick<
    CheckContext,
    | "journal"
    | "expectedActor"
    | "allowUnconstrainedActor"
    | "moneyStepPrefixes"
    | "runtimeChainId"
  >,
  workflow?: RuntimeWorkflowDefinition,
  /** R8 M-1/Low-1: two phases. "outside" (default, before the pid
   *  lock) runs ownership + definition refusals — the ledger lookup
   *  must not hold the lock (a stranger flood starved the sweeper).
   *  "locked" re-runs the concurrency-dependent legs — instance
   *  status, step-state, sibling single-flight, currentSteps — on a
   *  FRESH instance+history under the lock. Ownership can't change
   *  from row writes, so one outside pass is authoritative. */
  opts?: { phase?: "outside" | "locked" },
): Promise<DispatchOutcome | null> {
  const locked = opts?.phase === "locked";
  const denyOf = (own: { denied: CheckResult }): DispatchOutcome | null =>
    own.denied.allowed === false
      ? denied(command.commandId, own.denied.reasonCode, own.denied.message)
      : null;

  if (command.kind === "CancelProcess") {
    // Deterministic refusal first (R5 H-3): cancel is reachable on
    // ACTIVE/FAILED instances only — a terminal cancel can't land a row.
    if (!["ACTIVE", "FAILED"].includes(instance.status)) {
      return denied(
        command.commandId,
        CHECK_DENY.INSTANCE_NOT_ACTIVE,
        `instance ${instance.id} is ${instance.status}`,
      );
    }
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
    if (locked) return null; // cancel authority verified outside
    const own = await ownership(command, ctx, undefined, instance).catch(
      () => null,
    );
    return own && "denied" in own ? denyOf(own) : null;
  }

  // Ownership FIRST (R5 H-3): mirrors the post-insert identity leg —
  // a foreign actor is denied on identity before any step-state
  // verdict, so the gate leaks no step-state oracle.
  let degraded = false;
  if (!locked) {
    if (!ctx.expectedActor) {
      if (!ctx.allowUnconstrainedActor) {
        return denied(
          command.commandId,
          CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
          "no expectedActor lookup configured for a domain command",
        );
      }
    } else {
      const step = workflow?.steps.find((s) => s.stepId === command.stepId);
      const own = await ownership(command, ctx, step, instance).catch(
        () => null,
      );
      if (own && "denied" in own) return denyOf(own);
      if (own === null) degraded = true; // lookup threw — post-insert decides
    }
  }

  // ── deterministic state refusals (R5 H-3) — the same verdicts the
  // post-insert legs compute, run BEFORE insert so a command that
  // can never execute never lands a row.
  if (instance.status !== "ACTIVE") {
    return denied(
      command.commandId,
      CHECK_DENY.INSTANCE_NOT_ACTIVE,
      `instance ${instance.id} is ${instance.status}`,
    );
  }
  if (!workflow) {
    return denied(
      command.commandId,
      CHECK_DENY.WORKFLOW_UNRESOLVED,
      `no workflow definition for ${instance.workflowId}@${instance.version}`,
    );
  }
  const step = workflow.steps.find((s) => s.stepId === command.stepId);
  if (!step) {
    return denied(
      command.commandId,
      CHECK_DENY.STEP_NOT_FOUND,
      `step "${command.stepId}" not in ${workflow.workflowId}@${workflow.version}`,
    );
  }
  // Definition-declared kind gate — same fail-closed shape as the
  // post-insert leg (malformed ≠ absent).
  const allowedKinds = step.config?.allowedKinds;
  if (allowedKinds !== undefined) {
    if (
      !Array.isArray(allowedKinds) ||
      !allowedKinds.every((k) => typeof k === "string")
    ) {
      return denied(
        command.commandId,
        CHECK_DENY.KIND_NOT_ALLOWED,
        `step "${command.stepId}" declares malformed allowedKinds`,
      );
    }
    if (!allowedKinds.includes(command.kind)) {
      return denied(
        command.commandId,
        CHECK_DENY.KIND_NOT_ALLOWED,
        `kind ${command.kind} is not allowed on step "${command.stepId}"`,
      );
    }
  }
  // Step-state legs need history — locked phase only (R8 M-1/Low-1):
  // outside the lock the read is stale by construction (a completing
  // sibling flips stepState/currentSteps) and only the authoritative
  // in-lock re-check on a fresh projection may deny on it. A
  // truncated window is unsound for derivation: degrade to the
  // post-insert legs, which deny HISTORY_TRUNCATED themselves. Infra
  // errors degrade the same way (the gate is a shield, not the
  // authority).
  if (!locked) return null;
  const history = await ctx.journal
    .listByInstance(instance.id, { limit: PROCESS_HISTORY_CAP + 1 })
    .catch(() => null);
  if (history && history.length <= PROCESS_HISTORY_CAP) {
    const ss = stepStateLeg(command, history, instance.id);
    if ("denied" in ss) {
      return denied(
        command.commandId,
        ss.denied.reasonCode,
        ss.denied.message,
      );
    }
    // Single-flight (R4 H-3 + R6 H-2): a RUNNING sibling may be
    // mid-domain-call; a PENDING sibling is already the step's next
    // attempt — a fresh row on top of either is flood. Post-insert
    // this is a DEFER; pre-insert there is no row to reschedule —
    // DENIED is the honest verdict the caller re-issues.
    const sibling = history.find(
      (h) =>
        h.stepId === command.stepId &&
        h.commandId !== command.commandId &&
        (h.status === "RUNNING" || h.status === "PENDING"),
    );
    if (sibling) {
      return denied(
        command.commandId,
        CHECK_DENY.STEP_IN_FLIGHT,
        `step "${command.stepId}" has ${sibling.status} sibling ${sibling.commandId} — single-flight`,
      );
    }
    const missing = step.dependsOn.filter((d) => !ss.doneSteps.has(d));
    if (missing.length > 0) {
      return denied(
        command.commandId,
        CHECK_DENY.DEPS_UNSATISFIED,
        `step "${command.stepId}" dependsOn unsatisfied: ${missing.join(",")}`,
      );
    }
    if (
      instance.currentSteps.length > 0 &&
      !instance.currentSteps.includes(command.stepId)
    ) {
      return denied(
        command.commandId,
        CHECK_DENY.STEP_NOT_EXECUTABLE,
        `step "${command.stepId}" not executable on ${instance.id}`,
      );
    }
  }
  // Every deterministic leg passed (or degraded). The post-insert
  // legs re-run under the lock — the authoritative verdict.
  void degraded;
  return null;
}
