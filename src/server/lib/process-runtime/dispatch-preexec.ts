/**
 * SLICE-245-9 (EPIC-245): the pre-executor block of the claimed-
 * command leg — split from dispatch-exec.ts for the max-lines limit
 * (same module; the exec tail lives in dispatch-exec.ts).
 *
 *   runSystemChecks → check-error backoff → deny/defer mapping
 *     → CancelProcess fast-path → step/executor resolution
 *     → volatile-journal guard → money effect-attempt cap
 *
 * Returns either a resolved DispatchOutcome (the caller returns it
 * verbatim) or the pieces the executor leg needs.
 */
import type { ExecutionCommand } from "./commands";
import { CHECK_DENY, DEFAULT_MONEY_STEP_PREFIXES, runSystemChecks } from "./checks";
import type { CheckResult } from "./checks-legs";
import type { ClaimedWork } from "./dispatch-claim";
import { effectAttemptsOf } from "./dispatch-outcome";
import { sanitizeEcho } from "./text";
import type { DispatchDeps, DispatchOutcome } from "./dispatch";
import type { ExecutorPort, JournalPort } from "./ports";
import type { RuntimeProcessStep, RuntimeWorkflowDefinition } from "./types";

/** Checks+history+seam budget — the lease must outlive executor +
 *  this margin so a slow check can't burn the claim window (R2 H-5). */
export const CHECK_BUDGET_MS = 60_000;
/** CHECK_ERROR retries — bounded like lease recovery (R2 M-3). */
const CHECK_RETRY_MAX = 8;
const CHECK_RETRY_BASE_MS = 5_000;
const CHECK_RETRY_CAP_MS = 300_000;
/** Money-step executor attempt cap (R3 H-2): past it → NEEDS_RECONCILE. */
export const MONEY_ATTEMPT_MAX = 5;

export interface PreExecReady {
  check: Extract<CheckResult, { allowed: true }>;
  step: RuntimeProcessStep;
  executor: ExecutorPort;
  money: boolean;
  effectAttempts: number;
}

/** checks → verdict mapping → executor resolution. An `outcome`
 *  return means the leg already resolved (deny/defer/fail/terminal). */
export async function preExecLeg(a: {
  command: ExecutionCommand;
  work: ClaimedWork;
  deps: DispatchDeps;
  journal: JournalPort;
  instance: Awaited<ReturnType<DispatchDeps["instances"]["get"]>>;
  workflow: RuntimeWorkflowDefinition | undefined;
  sharedDeps: Record<string, unknown>;
  now: () => number;
}): Promise<{ outcome: DispatchOutcome } | PreExecReady> {
  const { command, deps, journal, instance, workflow, sharedDeps, now } = a;
  const { claimed, ls, lostLease, writeFailed, fail } = a.work;

  let check: CheckResult;
  try {
    check = await runSystemChecks(command, {
      journal,
      instance,
      workflow,
      expectedActor: deps.expectedActor,
      allowUnconstrainedActor: deps.allowUnconstrainedActor,
      runtimeChainId: deps.runtimeChainId,
      moneyStepPrefixes: deps.moneyStepPrefixes,
      delegation: deps.delegation,
      consent: deps.consent,
      policy: deps.policy,
      deps: sharedDeps,
      now,
    });
  } catch (e) {
    // A check-layer throw is infra (store/seam), not a verdict —
    // bounded backoff retry (R2 M-3): due at now+2^attempt*base so
    // a poison row can't spin every tick, and capped — the last
    // attempt lands CANCELLED, never an infinite requeue loop.
    if ((claimed.attempt ?? 1) >= CHECK_RETRY_MAX) {
      // R5 M-3: a check-layer INFRA failure that exhausts retries
      // is a refused attempt, not an execution failure — CANCELLED,
      // not FAILED (the step never ran; marking it FAILED would
      // poison the step-state derivation).
      return {
        outcome: await fail(
          "CHECK_ERROR_MAX_ATTEMPTS",
          e instanceof Error ? e.message : String(e),
        ),
      };
    }
    try {
      const backoff = Math.min(
        CHECK_RETRY_CAP_MS,
        CHECK_RETRY_BASE_MS * 2 ** Math.max(0, (claimed.attempt ?? 1) - 1),
      );
      const landed = await ls.requeue({
        incrementAttempt: true,
        scheduledAtMs: now() + backoff,
        lastError: "CHECK_ERROR",
      });
      if (!landed) return { outcome: lostLease() };
    } catch {
      return { outcome: writeFailed() };
    }
    return {
      outcome: {
        commandId: command.commandId,
        status: "IN_FLIGHT",
        reasonCode: CHECK_DENY.CHECK_ERROR,
        message: sanitizeEcho(e instanceof Error ? e.message : String(e)),
        replayed: false,
      },
    };
  }
  if (check.allowed === false) {
    return { outcome: await fail(check.reasonCode, check.message) };
  }
  if (check.allowed === "defer") {
    const at = now() + check.deferMs;
    try {
      const landed = await ls.requeue({
        scheduledAtMs: at,
        lastError: check.reasonCode,
      });
      if (!landed) return { outcome: lostLease() };
    } catch {
      return { outcome: writeFailed() };
    }
    return {
      outcome: {
        commandId: command.commandId,
        // R5 nit: AWAITING_APPROVAL is for the policy gate only —
        // step-state defers (STEP_IN_FLIGHT et al.) are DEFERRED.
        status:
          check.reasonCode === CHECK_DENY.POLICY_REQUIRES_APPROVAL
            ? "AWAITING_APPROVAL"
            : "DEFERRED",
        reasonCode: check.reasonCode,
        message: check.message,
        scheduledAtMs: at,
        replayed: false,
      },
    };
  }

  // CancelProcess is a kernel transition, not an executor call
  // (245-9 audit H-2): the row itself is the cancel marker.
  if (command.kind === "CancelProcess") {
    try {
      const landed = await ls.done({ status: "DONE", result: { cancelled: true } });
      if (!landed) return { outcome: lostLease() };
    } catch {
      return { outcome: writeFailed() };
    }
    return {
      outcome: { commandId: command.commandId, status: "DONE", replayed: false },
    };
  }
  const step = check.step;
  if (!step) {
    return {
      outcome: await fail(
        CHECK_DENY.STEP_NOT_FOUND,
        `allowed command "${command.commandId}" resolved no workflow step`,
      ),
    };
  }

  const executor = deps.resolveExecutor(step.stepType);
  if (!executor) {
    return {
      outcome: await fail(
        CHECK_DENY.EXECUTOR_UNRESOLVED,
        `no executor for stepType "${step.stepType}"`,
      ),
    };
  }

  // Volatile-journal guard (R2 M-6 — inverted): EVERY stepType is
  // side-effecting unless the executor declares purity — a future
  // money domain is guarded by default, not by prefix list.
  if (
    journal.volatile !== false &&
    !deps.allowVolatileJournal &&
    executor.allowsVolatileJournal !== true
  ) {
    return {
      outcome: await fail(
        CHECK_DENY.JOURNAL_VOLATILE,
        `stepType "${step.stepType}" requires a durable journal`,
      ),
    };
  }

  // Money prefixes are ADDITIVE (R3 H-4): defaults can't be
  // weakened by wiring — extras only extend coverage.
  const money = [
    ...DEFAULT_MONEY_STEP_PREFIXES,
    ...(deps.moneyStepPrefixes ?? []),
  ].some((p) => step.stepType.startsWith(p));

  // Effect-attempt cap on money paths (R3 H-2, R4 M-1): after
  // MONEY_ATTEMPT_MAX executor-bound attempts the row lands FAILED
  // NEEDS_RECONCILE — the domain call may or may not have
  // committed, so reconcile is a human/system decision, never
  // another blind retry. Infra requeues (check-error, deferral,
  // lease recovery) don't burn the cap — only attempts whose
  // outcome left effect state unknown count.
  const effectAttempts = effectAttemptsOf(claimed.result);
  if (money && effectAttempts >= MONEY_ATTEMPT_MAX) {
    return {
      outcome: await fail(
        "NEEDS_RECONCILE",
        `money step "${step.stepType}" reached ${MONEY_ATTEMPT_MAX} effect attempts`,
        "FAILED",
      ),
    };
  }
  return { check, step, executor, money, effectAttempts };
}
