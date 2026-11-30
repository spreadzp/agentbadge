/**
 * SLICE-245-9 (EPIC-245): the claimed-command execution leg —
 * split from dispatch.ts for the max-lines limit (same module;
 * dispatch.ts holds the public/system entries + dedup gate,
 * dispatch-outcome.ts the post-executor journal mapping).
 *
 *   withProcessLock → fenced claim (unique owner per attempt)
 *     → runSystemChecks → executor (bounded timeout)
 *     → fenced complete/reschedule — null = ownership lost, the
 *       caller sees LEASE_LOST, never a false DONE (audit C-2).
 */
import { randomUUID } from "node:crypto";

import type { ExecutionCommand } from "./commands";
import { CHECK_DENY, runSystemChecks } from "./checks";
import { claimCommandRow } from "./dispatch-claim";
import { withProcessLock } from "./locks";
import { sanitizeEcho } from "./text";
import type { DispatchDeps, DispatchOutcome } from "./dispatch";
import { applyOutcome, effectAttemptsOf } from "./dispatch-outcome";
import type { ExecutionOutcome } from "./ports";

const DEFAULT_EXECUTOR_TIMEOUT_MS = 25_000;
/** Checks+history+seam budget — the lease must outlive executor +
 *  this margin so a slow check can't burn the claim window (R2 H-5). */
const CHECK_BUDGET_MS = 60_000;
const DEFAULT_MONEY_PREFIXES: readonly string[] = ["supply-chain."];
/** CHECK_ERROR retries — bounded like lease recovery (R2 M-3). */
const CHECK_RETRY_MAX = 8;
const CHECK_RETRY_BASE_MS = 5_000;
const CHECK_RETRY_CAP_MS = 300_000;
/** Money-step executor attempt cap (R3 H-2): past it → NEEDS_RECONCILE. */
const MONEY_ATTEMPT_MAX = 5;

/** Shared post-insert leg: lock → fenced claim → checks → executor. */
export async function executeClaimed(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const now = deps.now ?? Date.now;
  const journal = deps.journal;
  const timeoutMs = deps.executorTimeoutMs ?? DEFAULT_EXECUTOR_TIMEOUT_MS;
  // leaseMs derives from the timeout + check budget (R2 H-5): a caller
  // pinning leaseMs below that margin is a config bug — fail fast.
  const leaseMs = deps.leaseMs ?? timeoutMs + CHECK_BUDGET_MS;
  if (leaseMs < timeoutMs + CHECK_BUDGET_MS / 2) {
    throw new Error(
      `PROCESS_RUNTIME lease invariant: leaseMs ${leaseMs} < executorTimeoutMs ${timeoutMs} + check budget`,
    );
  }
  return withProcessLock(command.processInstanceId, async () => {
    // A unique owner per attempt IS the fence (245-9 audit H-5): two
    // owners never share a token, so a stale writer's fenced writes
    // match 0 rows.
    const lease = {
      owner: `${deps.leaseOwner ?? "dispatch"}:${randomUUID()}`,
      untilMs: now() + leaseMs,
    };
    // Claim + journal-truth verify (R3 H-3 / R4 M-4): see
    // dispatch-claim.ts — null outcome branches already resolved the
    // leg (IN_FLIGHT / terminal fail); on success we get the STORED
    // command + the lease helpers.
    const c = await claimCommandRow({ command, journal, lease, now });
    if ("outcome" in c) return c.outcome;
    command = c.command;
    const { claimed, ls, lostLease, writeFailed, fail } = c;
    let instance: Awaited<ReturnType<DispatchDeps["instances"]["get"]>> = null;
    try {
      instance = await deps.instances.get(command.processInstanceId);
    } catch {
      // Instance read threw — the row stays RUNNING under our lease;
      // the sweep legs recover it. Honest state, no strand (R2 M-3).
      return { commandId: command.commandId, status: "IN_FLIGHT", replayed: false };
    }

    // Single lookups under the lock: instance → workflow → checks.
    const workflow = instance
      ? deps.resolveWorkflow(instance.workflowId, instance.version)
      : undefined;
    // Curated deps record shared by seams AND executors (R3 M-9,
    // R4 M-5): caller's executorDeps plus kernel-owned fields — which
    // spread LAST so wiring can't shadow them. Journal + auth seams
    // never reach a domain seam's or executor's deps surface.
    const sharedDeps = {
      ...(deps.executorDeps ?? {}),
      instances: deps.instances,
      resolveWorkflow: deps.resolveWorkflow,
    } as Record<string, unknown>;

    let check;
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
      // attempt lands FAILED, never an infinite requeue loop.
      if ((claimed.attempt ?? 1) >= CHECK_RETRY_MAX) {
        return fail(
          "CHECK_ERROR_MAX_ATTEMPTS",
          e instanceof Error ? e.message : String(e),
          "FAILED",
        );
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
        if (!landed) return lostLease();
      } catch {
        return writeFailed();
      }
      return {
        commandId: command.commandId,
        status: "IN_FLIGHT",
        reasonCode: CHECK_DENY.CHECK_ERROR,
        message: sanitizeEcho(e instanceof Error ? e.message : String(e)),
        replayed: false,
      };
    }
    if (check.allowed === false) {
      return fail(check.reasonCode, check.message);
    }
    if (check.allowed === "defer") {
      const at = now() + check.deferMs;
      try {
        const landed = await ls.requeue({
          scheduledAtMs: at,
          lastError: check.reasonCode,
        });
        if (!landed) return lostLease();
      } catch {
        return writeFailed();
      }
      return {
        commandId: command.commandId,
        status: "AWAITING_APPROVAL",
        reasonCode: check.reasonCode,
        message: check.message,
        scheduledAtMs: at,
        replayed: false,
      };
    }

    // CancelProcess is a kernel transition, not an executor call
    // (245-9 audit H-2): the row itself is the cancel marker.
    if (command.kind === "CancelProcess") {
      try {
        const landed = await ls.done({ status: "DONE", result: { cancelled: true } });
        if (!landed) return lostLease();
      } catch {
        return writeFailed();
      }
      return { commandId: command.commandId, status: "DONE", replayed: false };
    }
    const step = check.step;
    if (!step) {
      return fail(
        CHECK_DENY.STEP_NOT_FOUND,
        `allowed command "${command.commandId}" resolved no workflow step`,
      );
    }

    const executor = deps.resolveExecutor(step.stepType);
    if (!executor) {
      return fail(
        CHECK_DENY.EXECUTOR_UNRESOLVED,
        `no executor for stepType "${step.stepType}"`,
      );
    }

    // Volatile-journal guard (R2 M-6 — inverted): EVERY stepType is
    // side-effecting unless the executor declares purity — a future
    // money domain is guarded by default, not by prefix list.
    if (
      journal.volatile !== false &&
      !deps.allowVolatileJournal &&
      executor.allowsVolatileJournal !== true
    ) {
      return fail(
        CHECK_DENY.JOURNAL_VOLATILE,
        `stepType "${step.stepType}" requires a durable journal`,
      );
    }

    // Money prefixes are ADDITIVE (R3 H-4): defaults can't be
    // weakened by wiring — extras only extend coverage.
    const money = [
      ...DEFAULT_MONEY_PREFIXES,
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
      return fail(
        "NEEDS_RECONCILE",
        `money step "${step.stepType}" reached ${MONEY_ATTEMPT_MAX} effect attempts`,
        "FAILED",
      );
    }

    // Lease revalidation (R3 M-6): if checks+history already burned
    // the executor window the fence expires mid-call — a fenced
    // complete would then hit a recovered row. Bail early and let
    // the sweeper re-drive instead of orphaning the domain call.
    if (now() >= lease.untilMs - timeoutMs) {
      return {
        commandId: command.commandId,
        status: "IN_FLIGHT",
        reasonCode: "LEASE_STALE_PREEXEC",
        message: "remaining lease is below the executor window — deferring to recovery",
        replayed: false,
      };
    }
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outcome: ExecutionOutcome | undefined;
    let execError: unknown;
    try {
      outcome = await Promise.race([
        // RetryStep executes the ORIGINAL verified command (R4 H-1):
        // its payload satisfies the adapter schema and its actorRef
        // carries the actor authenticated at the original dispatch —
        // a SYSTEM retry marker can never reach the adapter.
        executor.execute(check.executeAs ?? command, {
          now,
          deps: sharedDeps,
          step,
          instance: instance ?? undefined,
          matchedWallet: check.matchedWallet,
          signal: ac.signal,
          attempt: claimed.attempt ?? 1,
          runtimeChainId: deps.runtimeChainId,
          // Step-scoped idempotency key (R4 H-3): an executor reaching
          // an external system dedups on this so a retried/orphaned
          // attempt can't double-commit.
          idempotencyKey: `${command.processInstanceId}:${command.stepId}`,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            ac.abort();
            reject(new Error("EXECUTOR_TIMEOUT"));
          }, timeoutMs);
          // Don't hold the event loop for a stale timer (R2 M-4).
          if (typeof timer?.unref === "function") timer.unref();
        }),
      ]);
    } catch (e) {
      execError = e;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return applyOutcome({
      commandId: command.commandId,
      ls,
      lostLease,
      writeFailed,
      fail,
      money,
      moneyRetryBaseMs: 1_000,
      moneyMaxAttempts: MONEY_ATTEMPT_MAX,
      effectAttempts,
      now,
      outcome,
      execError,
      isTimeout: execError instanceof Error && execError.message === "EXECUTOR_TIMEOUT",
      timeoutMs,
    });
  });
}
