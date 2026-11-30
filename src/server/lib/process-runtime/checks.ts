/**
 * SLICE-245-3 (EPIC-245, D-245-Q9): runSystemChecks — the mandatory
 * ordered check series hard-coded in the kernel (NOT a provider
 * registry; a domain can't substitute the system layers):
 *
 *   identity/auth → idempotency → step state + deps → delegation-stub
 *   (246) → consent-stub (249) → policy seam (no policy → ALLOW)
 *
 * Every failure is a typed DENY with reasonCode — fail-closed
 * everywhere; the only "absent → pass" positions are the three
 * designated seams (delegation/consent unbuilt, policy optional).
 */
import { isSystemKind, type ExecutionCommand } from "./commands";
import type { ProcessInstance } from "./instance";
import type {
  ConsentPort,
  DelegationPort,
  ExecutorContext,
  ExpectedActorLookup,
  JournalPort,
  PolicyPort,
} from "./ports";
import type {
  ActorRef,
  ExternalReference,
  ProcessStep,
  RuntimeWorkflowDefinition,
} from "./types";

// ---------- typed denials ----------

export const CHECK_DENY = {
  INSTANCE_NOT_FOUND: "INSTANCE_NOT_FOUND",
  INSTANCE_NOT_ACTIVE: "INSTANCE_NOT_ACTIVE",
  ACTOR_TYPE_MISMATCH: "ACTOR_TYPE_MISMATCH",
  ACTOR_MISMATCH: "ACTOR_MISMATCH",
  COMMAND_STATE: "COMMAND_STATE",
  WORKFLOW_UNRESOLVED: "WORKFLOW_UNRESOLVED",
  STEP_NOT_FOUND: "STEP_NOT_FOUND",
  STEP_ALREADY_DONE: "STEP_ALREADY_DONE",
  STEP_NOT_EXECUTABLE: "STEP_NOT_EXECUTABLE",
  DEPS_UNSATISFIED: "DEPS_UNSATISFIED",
  DELEGATION_DENIED: "DELEGATION_DENIED",
  CONSENT_DENIED: "CONSENT_DENIED",
  POLICY_DENIED: "POLICY_DENIED",
  POLICY_REQUIRES_APPROVAL: "POLICY_REQUIRES_APPROVAL",
  EXECUTOR_UNRESOLVED: "EXECUTOR_UNRESOLVED",
  EXECUTOR_ERROR: "EXECUTOR_ERROR",
} as const;
export type CheckDenyCode = (typeof CHECK_DENY)[keyof typeof CHECK_DENY];

/** Policy REQUIRE_APPROVAL → sweeper re-check cadence. */
export const APPROVAL_RECHECK_MS = 300_000;

const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const bound = (s: string, n = 200): string =>
  s.replace(ECHO_BAD, "").slice(0, n);

export interface CheckContext {
  journal: JournalPort;
  /** Resolved by dispatch under the lock — null = instance not found. */
  instance: ProcessInstance | null;
  /** Resolved via DispatchDeps.resolveWorkflow — may be absent. */
  workflow?: RuntimeWorkflowDefinition;
  expectedActor?: ExpectedActorLookup;
  delegation?: DelegationPort;
  consent?: ConsentPort;
  policy?: PolicyPort;
  /** Pass-through deps record shared with executors/seams. */
  deps: Record<string, unknown>;
  now: () => number;
}

export type CheckResult =
  | { allowed: true; step: ProcessStep }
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

const refKey = (r: ExternalReference): string =>
  `${r.namespace}#${r.referenceType}#${r.value}`;

/** Two ActorRefs are the same actor iff they share an externalReference. */
export const sameActor = (a: ActorRef, b: ActorRef): boolean =>
  a.externalReferences.some((ra) =>
    b.externalReferences.some((rb) => refKey(rb) === refKey(ra)),
  );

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
  const step = ctx.workflow?.steps.find((s) => s.stepId === command.stepId);
  const execCtx: ExecutorContext = { now: ctx.now, deps: ctx.deps };

  // ── 1. identity/auth ─────────────────────────────────────────
  // SYSTEM identity is reserved for runtime-issued sys:* commands;
  // a SYSTEM actor issuing domain commands is a construction bug.
  if (sys !== (command.actorRef.type === "SYSTEM")) {
    return deny(
      CHECK_DENY.ACTOR_TYPE_MISMATCH,
      `kind ${command.kind} requires actor type ${
        sys ? "SYSTEM" : "non-SYSTEM"
      }, got ${command.actorRef.type}`,
    );
  }
  if (!sys && ctx.expectedActor) {
    const want = ctx.expectedActor(command, { step, instance: instance ?? undefined });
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

  // ── 3. step state + dependsOn ────────────────────────────────
  if (!instance) {
    return deny(CHECK_DENY.INSTANCE_NOT_FOUND, `no instance ${command.processInstanceId}`);
  }
  if (instance.status !== "ACTIVE") {
    return deny(
      CHECK_DENY.INSTANCE_NOT_ACTIVE,
      `instance ${instance.id} is ${instance.status}`,
    );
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
  const history = await ctx.journal.listByInstance(instance.id);
  const doneSteps = new Set(
    history.filter((h) => h.status === "DONE").map((h) => h.stepId),
  );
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
      step,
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
