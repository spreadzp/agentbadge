/**
 * SLICE-245-3 (EPIC-245, D-245-Q9): runSystemChecks — the mandatory
 * ordered check series hard-coded in the kernel (NOT a provider
 * registry; a domain can't substitute the system layers):
 * identity → idempotency → step state+deps → delegation/consent stubs → policy.
 * Every failure is a typed DENY — the only "absent → pass" positions
 * are the designated seams (delegation/consent unbuilt, policy optional).
 */
import { isSystemKind, type ExecutionCommand } from "./commands";
import { sanitizeEcho } from "./text";
import type { ProcessInstance } from "./instance";
import type {
  ConsentPort,
  DelegationPort,
  ExecutorContext,
  ExpectedActorLookup,
  JournalPort,
  PolicyPort,
} from "./ports";
import type { RuntimeProcessStep, RuntimeWorkflowDefinition } from "./types";

// ---------- typed denials ----------

export const CHECK_DENY = {
  INSTANCE_NOT_FOUND: "INSTANCE_NOT_FOUND",
  INSTANCE_NOT_ACTIVE: "INSTANCE_NOT_ACTIVE",
  ACTOR_TYPE_MISMATCH: "ACTOR_TYPE_MISMATCH",
  ACTOR_MISMATCH: "ACTOR_MISMATCH",
  ACTOR_LOOKUP_UNCONFIGURED: "ACTOR_LOOKUP_UNCONFIGURED",
  COMMAND_STATE: "COMMAND_STATE",
  WORKFLOW_UNRESOLVED: "WORKFLOW_UNRESOLVED",
  STEP_NOT_FOUND: "STEP_NOT_FOUND",
  STEP_ALREADY_DONE: "STEP_ALREADY_DONE",
  STEP_FAILED: "STEP_FAILED",
  STEP_NOT_EXECUTABLE: "STEP_NOT_EXECUTABLE",
  KIND_STEP_MISMATCH: "KIND_STEP_MISMATCH",
  DEPS_UNSATISFIED: "DEPS_UNSATISFIED",
  DELEGATION_DENIED: "DELEGATION_DENIED",
  CONSENT_DENIED: "CONSENT_DENIED",
  POLICY_DENIED: "POLICY_DENIED",
  POLICY_REQUIRES_APPROVAL: "POLICY_REQUIRES_APPROVAL",
  EXECUTOR_UNRESOLVED: "EXECUTOR_UNRESOLVED",
  EXECUTOR_ERROR: "EXECUTOR_ERROR",
  EXECUTOR_TIMEOUT: "EXECUTOR_TIMEOUT",
  LEASE_LOST: "LEASE_LOST",
  JOURNAL_VOLATILE: "JOURNAL_VOLATILE",
  REPLAY_MISMATCH: "REPLAY_MISMATCH",
  SYSTEM_KIND_EXTERNAL: "SYSTEM_KIND_EXTERNAL",
  CHECK_ERROR: "CHECK_ERROR",
} as const;
export type CheckDenyCode = (typeof CHECK_DENY)[keyof typeof CHECK_DENY];

/** Policy REQUIRE_APPROVAL → sweeper re-check cadence. */
export const APPROVAL_RECHECK_MS = 300_000;

const bound = (s: string, n = 200): string => sanitizeEcho(s, n);

export interface CheckContext {
  journal: JournalPort;
  /** Resolved by dispatch under the lock — null = instance not found. */
  instance: ProcessInstance | null;
  /** Resolved via DispatchDeps.resolveWorkflow — may be absent. */
  workflow?: RuntimeWorkflowDefinition;
  expectedActor?: ExpectedActorLookup;
  /**
   * Explicit opt-out of the actor-ownership layer (245-9 audit C-1):
   * without it, a missing lookup is fail-CLOSED, not "unconstrained".
   */
  allowUnconstrainedActor?: boolean;
  delegation?: DelegationPort;
  consent?: ConsentPort;
  policy?: PolicyPort;
  /** Pass-through deps record shared with executors/seams. */
  deps: Record<string, unknown>;
  now: () => number;
}

export type CheckResult =
  /**
   * step === null → lifecycle command (CancelProcess): checks passed,
   * no workflow step to route — dispatch handles the transition.
   */
  | { allowed: true; step: RuntimeProcessStep | null }
  | { allowed: false; reasonCode: string; message: string }
  | { allowed: "defer"; reasonCode: string; message: string; deferMs: number };

const deny = (reasonCode: string, message: string): CheckResult => ({
  allowed: false,
  reasonCode,
  message: bound(message),
});
const defer = (reasonCode: string, message: string, deferMs: number): CheckResult => ({
  allowed: "defer",
  reasonCode,
  message: bound(message),
  deferMs,
});

// ---------- actor helpers ----------
// Moved to checks-actors.ts for the max-lines limit (same module —
// re-export keeps the import surface unchanged).
import { sameActor } from "./checks-actors";
export { sameActor };

// ---------- the ordered series ----------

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
  if (!sys) {
    // Ownership: expectedActor is REQUIRED for domain commands —
    // an absent lookup is a wiring bug, not "unconstrained" (audit
    // C-1). Opt out explicitly for unconstrained steps.
    if (!ctx.expectedActor && !ctx.allowUnconstrainedActor) {
      return deny(
        CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
        "no expectedActor lookup configured for a domain command",
      );
    }
    const want = await ctx.expectedActor?.(command, {
      step: step ?? undefined,
      instance: instance ?? undefined,
    });
    if (want && !sameActor(want, command.actorRef)) {
      return deny(
        CHECK_DENY.ACTOR_MISMATCH,
        `command actor is not the step owner for "${command.stepId}"`,
      );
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
  if (instance.status !== "ACTIVE") {
    return deny(
      CHECK_DENY.INSTANCE_NOT_ACTIVE,
      `instance ${instance.id} is ${instance.status}`,
    );
  }

  // CancelProcess is a lifecycle transition — it owns no workflow
  // step; the step legs below do not apply (245-9 audit H-2).
  if (isCancel) {
    return finish(command, ctx, execCtx, instance, null);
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
  if (sys && !step.stepType.startsWith("system.")) {
    return deny(
      CHECK_DENY.KIND_STEP_MISMATCH,
      `system kind ${command.kind} cannot drive stepType "${step.stepType}"`,
    );
  }

  const history = await ctx.journal.listByInstance(instance.id);
  const doneSteps = new Set(
    history.filter((h) => h.status === "DONE").map((h) => h.stepId),
  );
  const failedSteps = new Set(
    history.filter((h) => h.status === "FAILED").map((h) => h.stepId),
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

  return finish(command, ctx, execCtx, instance, step);
}

/** Tail of the ordered series — seams + policy (shared by cancel). */
async function finish(
  command: ExecutionCommand,
  ctx: CheckContext,
  execCtx: ExecutorContext,
  instance: ProcessInstance,
  step: RuntimeProcessStep | null,
): Promise<CheckResult> {
  // ── 4. delegation seam (stub → 246) ──────────────────────────
  const del = ctx.delegation ? await ctx.delegation.check(command, execCtx) : undefined;
  if (del && !del.allowed) {
    return deny(del.reasonCode ?? CHECK_DENY.DELEGATION_DENIED, del.message ?? "delegation denied");
  }

  // ── 5. consent seam (stub → 249) ─────────────────────────────
  const con = ctx.consent ? await ctx.consent.check(command, execCtx) : undefined;
  if (con && !con.allowed) {
    return deny(con.reasonCode ?? CHECK_DENY.CONSENT_DENIED, con.message ?? "consent denied");
  }

  // ── 6. policy seam — optional; absent → ALLOW ────────────────
  if (ctx.policy) {
    const decision = await ctx.policy.evaluate(command, {
      ...execCtx,
      instance,
      step: step ?? undefined,
    });
    if (decision.verdict === "DENY") {
      return deny(decision.reasonCode ?? CHECK_DENY.POLICY_DENIED, decision.message ?? "policy denied");
    }
    if (decision.verdict === "REQUIRE_APPROVAL") {
      return defer(
        decision.reasonCode ?? CHECK_DENY.POLICY_REQUIRES_APPROVAL,
        decision.message ?? "policy requires approval",
        APPROVAL_RECHECK_MS,
      );
    }
  }

  return { allowed: true, step };
}
