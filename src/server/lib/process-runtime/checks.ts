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
import {
  matchActor,
  ownership,
  retryActorLeg,
  sameActor,
} from "./checks-actors";
import {
  CHECK_DENY,
  deny,
  defer,
  finish,
  stepStateLeg,
  type CheckContext,
  type CheckResult,
} from "./checks-legs";

export {
  APPROVAL_RECHECK_MS,
  CHECK_DENY,
  DEFAULT_MONEY_STEP_PREFIXES,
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
  // Step-state derivation + terminal enforcement (R3 H-1/H-3) —
  // checks-legs.stepStateLeg: failed/done sets + STEP_FAILED /
  // STEP_ALREADY_DONE denials.
  const ss = stepStateLeg(command, history, instance.id);
  if ("denied" in ss) return ss.denied;
  const { doneSteps, failedSteps } = ss;
  // Step-level single-flight (R4 audit H-3): a RUNNING sibling row on
  // the same step means another attempt may be mid-domain-call right
  // now (orphaned cross-replica claim, zombie lease) — defer rather
  // than let two commandIds execute the step. Our own claimed row is
  // excluded by commandId. PENDING siblings are ignored: a queued row
  // is definitionally not mid-effect, and count-down ordering settles
  // whoever claims first (STEP_ALREADY_DONE catches the loser).
  // Blocking on PENDING too would mutual-defer every dispatch race.
  const sibling = history.find(
    (h) =>
      h.stepId === command.stepId &&
      h.commandId !== command.commandId &&
      h.status === "RUNNING",
  );
  if (sibling) {
    // The sibling lands terminal (or its lease dies and is recovered),
    // then we re-check. The wake is jittered per commandId+attempt
    // (R5 nit): two rows that mutually deferred must not re-sync
    // every round, and a constant per-id jitter re-collides on every
    // retry — folding the attempt count re-randomizes each wake.
    const jitter =
      (([...command.commandId].reduce((a, c) => a + c.charCodeAt(0), 0) ^
        ((row.attempt ?? 0) * 0x9e3779b1)) >>>
        0) %
      15_000;
    const leaseLeft =
      sibling.leaseUntilMs !== null ? sibling.leaseUntilMs - ctx.now() : 0;
    return defer(
      CHECK_DENY.STEP_IN_FLIGHT,
      `step "${command.stepId}" has in-flight sibling ${sibling.commandId} — single-flight`,
      Math.min(Math.max(5_000, leaseLeft), 30_000) + jitter,
    );
  }
  // RetryStep re-derivation (R4 audit H-1): the executor must run the
  // FAILED command's stored payload — a SYSTEM marker with an empty
  // payload fails the adapter schema and carries no wallet, so the
  // terminal money states were unreachable (unrecoverable). The
  // stored command's actorRef was authenticated at its dispatch, so
  // re-running the ownership leg AS that actor is the honest
  // authority model: the operator authorized the retry at the route,
  // the step executes as its original verified actor.
  let executeAs: ExecutionCommand | undefined;
  if (command.kind === "RetryStep") {
    const leg = await retryActorLeg(
      command,
      ctx,
      step,
      instance,
      history,
      failedSteps,
    );
    if ("denied" in leg) return leg.denied;
    executeAs = leg.executeAs;
    matchedWallet = leg.matchedWallet ?? matchedWallet;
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

  return finish(command, ctx, execCtx, instance, step, matchedWallet, executeAs);
}
