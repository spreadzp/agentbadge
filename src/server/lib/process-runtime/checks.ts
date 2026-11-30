/**
 * SLICE-245-3 (EPIC-245, D-245-Q9): runSystemChecks — the mandatory
 * ordered check series hard-coded in the kernel (NOT a provider
 * registry; a domain can't substitute the system layers):
 * identity → idempotency → step state+deps → delegation/consent stubs → policy.
 * Every failure is a typed DENY — the only "absent → pass" positions
 * are the designated seams (delegation/consent unbuilt, policy optional).
 *
 * Split for the max-lines limit: CHECK_DENY + types + deny/defer +
 * the tail leg live in checks-legs.ts; actor identity helpers +
 * the ownership leg in checks-actors.ts. Re-exports keep the import
 * surface unchanged.
 */
import { isSystemKind, type ExecutionCommand } from "./commands";
import { PROCESS_HISTORY_CAP } from "./instance";
import type { ExecutorContext } from "./ports";
import { matchActor, ownership, sameActor } from "./checks-actors";
import {
  CHECK_DENY,
  deny,
  finish,
  type CheckContext,
  type CheckResult,
} from "./checks-legs";

export {
  APPROVAL_RECHECK_MS,
  CHECK_DENY,
  type CheckContext,
  type CheckDenyCode,
  type CheckResult,
} from "./checks-legs";
export { sameActor };

/**
 * Run the system checks for a claimed command. Instance and workflow
 * are resolved by dispatch under the process lock (single lookup each)
 * and supplied via ctx. Returns the resolved step on success so
 * dispatch can route the executor without a second lookup.
 */
export async function runSystemChecks(
  command: ExecutionCommand,
  ctx: CheckContext,
): Promise<CheckResult> {
  const sys = isSystemKind(command.kind);
  const instance = ctx.instance;
  const isCancel = command.kind === "CancelProcess";
  const step = ctx.workflow?.steps.find((s) => s.stepId === command.stepId);
  const execCtx: ExecutorContext = { now: ctx.now, deps: ctx.deps };

  // ── 1. identity/auth ─────────────────────────────────────────
  // SYSTEM identity is reserved for runtime-issued sys:* commands —
  // dispatch() already refuses system kinds at the public entry and
  // dispatchSystem() verifies the deterministic id; this leg is
  // defense-in-depth, not the boundary (245-9 audit C-1).
  if (sys !== (command.actorRef.type === "SYSTEM")) {
    return deny(
      CHECK_DENY.ACTOR_TYPE_MISMATCH,
      `kind ${command.kind} requires actor type ${
        sys ? "SYSTEM" : "non-SYSTEM"
      }, got ${command.actorRef.type}`,
    );
  }
  let matchedWallet: { namespace: string; value: string } | undefined;
  if (!sys && !isCancel) {
    // Ownership: expectedActor is REQUIRED for domain commands —
    // an absent lookup is a wiring bug, not "unconstrained" (audit
    // C-1). Opt out explicitly for unconstrained steps. Cancel is
    // exempt here — its authority is the initiator, decided at the
    // cancel leg once the instance is proven (R2 H-1).
    if (!ctx.expectedActor && !ctx.allowUnconstrainedActor) {
      return deny(
        CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
        "no expectedActor lookup configured for a domain command",
      );
    }
    if (ctx.expectedActor) {
      const own = await ownership(
        command,
        ctx,
        step ?? undefined,
        instance ?? undefined,
      );
      if ("denied" in own) return own.denied;
      matchedWallet = own.matchedWallet;
    }
  }

  // ── 2. idempotency ───────────────────────────────────────────
  // Real dedup happened at journal.insert (before the lock). This
  // layer guards the invariant: by now our row is claimed RUNNING —
  // anything else is a state violation, fail closed.
  const row = await ctx.journal.getByCommandId(command.commandId);
  if (!row || (row.status !== "RUNNING" && row.status !== "PENDING")) {
    return deny(
      CHECK_DENY.COMMAND_STATE,
      `journal row ${command.commandId} in unexpected state ${row?.status ?? "missing"}`,
    );
  }

  // ── 3. instance + step state ─────────────────────────────────
  if (!instance) {
    return deny(CHECK_DENY.INSTANCE_NOT_FOUND, `no instance ${command.processInstanceId}`);
  }
  // CancelProcess is reachable on ACTIVE *and* FAILED instances (R2
  // H-4) — a FAILED instance without a cancel path bricks every
  // participant's position. COMPLETED/CANCELLED stay terminal.
  const cancelStates: readonly string[] = ["ACTIVE", "FAILED"];
  const allowed = isCancel ? cancelStates.includes(instance.status) : instance.status === "ACTIVE";
  if (!allowed) {
    return deny(
      CHECK_DENY.INSTANCE_NOT_ACTIVE,
      `instance ${instance.id} is ${instance.status}`,
    );
  }

  // CancelProcess is a lifecycle transition — it owns no workflow
  // step; the step legs below do not apply (245-9 audit H-2).
  if (isCancel) {
    // Cancel authority (R2 H-1): the initiator recorded on the init
    // row is the owner; instances without one fall back to the
    // lookup — {any} grants, {none}/undefined deny.
    if (instance.initiator) {
      const m = matchActor(instance.initiator, command.actorRef, ctx.runtimeChainId);
      if (!m.ok) {
        return deny(
          CHECK_DENY.CANCEL_NOT_AUTHORIZED,
          "only the initiator may cancel this process",
        );
      }
    } else if (!ctx.expectedActor && !ctx.allowUnconstrainedActor) {
      return deny(
        CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
        "no cancel authority configured (no initiator, no lookup)",
      );
    } else if (ctx.expectedActor) {
      const own = await ownership(command, ctx, undefined, instance);
      if ("denied" in own) return own.denied;
    }
    return finish(command, ctx, execCtx, instance, null, matchedWallet);
  }

  if (!ctx.workflow) {
    return deny(
      CHECK_DENY.WORKFLOW_UNRESOLVED,
      `no workflow definition for ${instance.workflowId}@${instance.version}`,
    );
  }
  if (!step) {
    return deny(
      CHECK_DENY.STEP_NOT_FOUND,
      `step "${command.stepId}" not in ${ctx.workflow.workflowId}@${ctx.workflow.version}`,
    );
  }

  // kind ↔ stepType binding (audit C-1/H-2): system kinds drive only
  // system.* steps — a WakeStep can never execute a domain step.
  // RetryStep is the exception (R2 H-4): it is precisely the operator
  // recovery for a FAILED domain step, so it may target any stepType.
  if (
    sys &&
    command.kind !== "RetryStep" &&
    !step.stepType.startsWith("system.")
  ) {
    return deny(
      CHECK_DENY.KIND_STEP_MISMATCH,
      `system kind ${command.kind} cannot drive stepType "${step.stepType}"`,
    );
  }

  // Definition-declared kind gate (R2 M-1): a step may pin the domain
  // kinds that drive it — CompleteStep can't drive a step that only
  // accepts SubmitEvidence. A malformed declaration is fail-CLOSED
  // (R3 M-7): non-array ≠ absent — it means the definition lied.
  const allowedKinds = step.config?.allowedKinds;
  if (!sys && allowedKinds !== undefined) {
    if (
      !Array.isArray(allowedKinds) ||
      !allowedKinds.every((k) => typeof k === "string")
    ) {
      return deny(
        CHECK_DENY.KIND_NOT_ALLOWED,
        `step "${command.stepId}" declares malformed allowedKinds`,
      );
    }
    if (!(allowedKinds as string[]).includes(command.kind)) {
      return deny(
        CHECK_DENY.KIND_NOT_ALLOWED,
        `kind ${command.kind} is not allowed on step "${command.stepId}"`,
      );
    }
  }

  // Bounded history read (R2 M-8, R3 H-3): reads are newest-N —
  // past the cap the window is not the full history, so step-state
  // derivation would be unsound. Fail closed rather than guess:
  // CancelProcess stays reachable (it never reaches this leg).
  const history = await ctx.journal.listByInstance(instance.id, {
    limit: PROCESS_HISTORY_CAP + 1,
  });
  if (history.length > PROCESS_HISTORY_CAP) {
    return deny(
      CHECK_DENY.HISTORY_TRUNCATED,
      `instance ${instance.id} history exceeds ${PROCESS_HISTORY_CAP} rows — refusing to derive step state from a truncated window`,
    );
  }
  const doneSteps = new Set(
    history.filter((h) => h.status === "DONE").map((h) => h.stepId),
  );
  // FAILED counts only as the step's LATEST TERMINAL outcome (R3
  // H-1): only a DONE can supersede it — a CANCELLED denial row or a
  // RUNNING retry (incl. our own claimed row) must never mask the
  // halt, or a FAILED step would be re-enterable through any fresh
  // commandId / denial attempt.
  const latestByStep = new Map<string, string>();
  for (const h of history) {
    if (h.status === "DONE" || h.status === "FAILED")
      latestByStep.set(h.stepId, h.status);
  }
  const failedSteps = new Set(
    [...latestByStep.entries()]
      .filter(([s, st]) => st === "FAILED" && !doneSteps.has(s))
      .map(([s]) => s),
  );
  // FAILED is terminal per step (audit H-3): a re-attempt rides a new
  // commandId but the step already failed — only the runtime's own
  // RetryStep (operator recovery) may re-enter.
  if (failedSteps.has(command.stepId) && command.kind !== "RetryStep") {
    return deny(
      CHECK_DENY.STEP_FAILED,
      `step "${command.stepId}" already FAILED on ${instance.id}`,
    );
  }
  if (doneSteps.has(command.stepId)) {
    return deny(
      CHECK_DENY.STEP_ALREADY_DONE,
      `step "${command.stepId}" already DONE on ${instance.id}`,
    );
  }
  const missing = step.dependsOn.filter((d) => !doneSteps.has(d));
  if (missing.length > 0) {
    return deny(
      CHECK_DENY.DEPS_UNSATISFIED,
      `step "${command.stepId}" dependsOn unsatisfied: ${missing.join(",")}`,
    );
  }
  // currentSteps membership is enforced for domain commands when the
  // store maintains the list; system commands mutate executability
  // (wake/retry bring a step back) and are exempt by construction.
  // Runs after the deps leg — DEPS_UNSATISFIED is the actionable
  // reason when both would fire.
  if (
    !sys &&
    instance.currentSteps.length > 0 &&
    !instance.currentSteps.includes(command.stepId)
  ) {
    return deny(
      CHECK_DENY.STEP_NOT_EXECUTABLE,
      `step "${command.stepId}" not executable on ${instance.id}`,
    );
  }

  return finish(command, ctx, execCtx, instance, step, matchedWallet);
}
