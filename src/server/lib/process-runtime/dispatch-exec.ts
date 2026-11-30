/**
 * SLICE-245-9 (EPIC-245): the claimed-command execution leg —
 * split from dispatch.ts for the max-lines limit (same module;
 * dispatch.ts holds the public/system entries + dedup gate).
 *
 *   withProcessLock → fenced claim (unique owner per attempt)
 *     → runSystemChecks → executor (bounded timeout)
 *     → fenced complete/reschedule — null = ownership lost, the
 *       caller sees LEASE_LOST, never a false DONE (audit C-2).
 */
import { randomUUID } from "node:crypto";

import type { ExecutionCommand } from "./commands";
import { CHECK_DENY, runSystemChecks } from "./checks";
import { withProcessLock } from "./locks";
import { capJson, sanitizeEcho } from "./text";
import type { DispatchDeps, DispatchOutcome } from "./dispatch";
import type { JournalEntryView } from "./ports";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_EXECUTOR_TIMEOUT_MS = 25_000;
const DEFAULT_MONEY_PREFIXES: readonly string[] = ["supply-chain."];

/** Shared post-insert leg: lock → fenced claim → checks → executor. */
export async function executeClaimed(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const now = deps.now ?? Date.now;
  const journal = deps.journal;
  return withProcessLock(command.processInstanceId, async () => {
    // A unique owner per attempt IS the fence (245-9 audit H-5): two
    // owners never share a token, so a stale writer's fenced writes
    // match 0 rows.
    const lease = {
      owner: `${deps.leaseOwner ?? "dispatch"}:${randomUUID()}`,
      untilMs: now() + (deps.leaseMs ?? DEFAULT_LEASE_MS),
    };
    const claimed = await journal.claim(command.commandId, lease);
    if (!claimed) {
      // A sweeper or a racing dispatch holds the row — honest state.
      return { commandId: command.commandId, status: "IN_FLIGHT", replayed: false };
    }

    const lostLease = (): DispatchOutcome => ({
      commandId: command.commandId,
      status: "IN_FLIGHT",
      reasonCode: CHECK_DENY.LEASE_LOST,
      message:
        "journal ownership was recovered away mid-run — the recorded row is authoritative",
      replayed: false,
    });
    const done = (outcome: {
      status: "DONE" | "FAILED" | "CANCELLED";
      result?: unknown;
      lastError?: string;
    }): Promise<JournalEntryView | null> =>
      journal.complete(command.commandId, outcome, lease);
    const requeue = (args: {
      scheduledAtMs?: number | null;
      lastError?: string;
      incrementAttempt?: boolean;
    }): Promise<JournalEntryView | null> =>
      journal.reschedule(command.commandId, args, lease);

    const fail = async (
      reasonCode: string,
      message: string,
      status: DispatchOutcome["status"] = "DENIED",
    ): Promise<DispatchOutcome> => {
      // A refused attempt never executed — journal CANCELLED, not
      // FAILED: execution failures are a different, terminal leg
      // (a DENY must not mark the instance failed).
      const landed = await done({
        status: status === "FAILED" ? "FAILED" : "CANCELLED",
        result: { reasonCode, message: sanitizeEcho(message) },
        lastError: `${reasonCode}: ${sanitizeEcho(message)}`,
      });
      if (!landed) return lostLease();
      return {
        commandId: command.commandId,
        status,
        reasonCode,
        message: sanitizeEcho(message),
        replayed: false,
      };
    };

    // Single lookups under the lock: instance → workflow → checks.
    const instance = await deps.instances.get(command.processInstanceId);
    const workflow = instance
      ? deps.resolveWorkflow(instance.workflowId, instance.version)
      : undefined;

    let check;
    try {
      check = await runSystemChecks(command, {
        journal,
        instance,
        workflow,
        expectedActor: deps.expectedActor,
        allowUnconstrainedActor: deps.allowUnconstrainedActor,
        delegation: deps.delegation,
        consent: deps.consent,
        policy: deps.policy,
        deps: deps as unknown as Record<string, unknown>,
        now,
      });
    } catch (e) {
      // A check-layer throw is infra (store/seam), not a verdict —
      // requeue for a later attempt instead of stranding the row
      // RUNNING until lease expiry (245-9 audit M-8). Best-effort:
      // if the store is down the lease-recovery leg still picks it up.
      try {
        await requeue({ incrementAttempt: true, lastError: "CHECK_ERROR" });
      } catch {
        /* lease recovery covers it */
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
      const landed = await requeue({
        scheduledAtMs: at,
        lastError: check.reasonCode,
      });
      if (!landed) return lostLease();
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
      const landed = await done({ status: "DONE", result: { cancelled: true } });
      if (!landed) return lostLease();
      return { commandId: command.commandId, status: "DONE", replayed: false };
    }
    const step = check.step;
    if (!step) {
      return fail(
        CHECK_DENY.STEP_NOT_FOUND,
        `allowed command "${command.commandId}" resolved no workflow step`,
      );
    }

    // Money steps need a durable journal (245-9 audit M-10): on a
    // volatile store a restart drops dedup state and replay re-runs.
    const money = (deps.moneyStepPrefixes ?? DEFAULT_MONEY_PREFIXES).some(
      (p) => step.stepType.startsWith(p),
    );
    if (money && journal.volatile !== false && !deps.allowVolatileJournal) {
      return fail(
        CHECK_DENY.JOURNAL_VOLATILE,
        `stepType "${step.stepType}" requires a durable journal`,
      );
    }

    const executor = deps.resolveExecutor(step.stepType);
    if (!executor) {
      return fail(
        CHECK_DENY.EXECUTOR_UNRESOLVED,
        `no executor for stepType "${step.stepType}"`,
      );
    }

    const timeoutMs = deps.executorTimeoutMs ?? DEFAULT_EXECUTOR_TIMEOUT_MS;
    let outcome;
    try {
      outcome = await Promise.race([
        executor.execute(command, {
          now,
          deps: deps as unknown as Record<string, unknown>,
          step,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("EXECUTOR_TIMEOUT")), timeoutMs),
        ),
      ]);
    } catch (e) {
      const isTimeout = e instanceof Error && e.message === "EXECUTOR_TIMEOUT";
      const msg = sanitizeEcho(
        isTimeout
          ? `executor exceeded ${timeoutMs}ms`
          : e instanceof Error
            ? e.message
            : String(e),
      );
      // A timeout is terminal FAILED, not a retry: the executor may
      // have committed a side effect — a re-run must not be implicit
      // (245-9 audit C-2). Same for a reentrancy throw.
      return fail(
        isTimeout ? CHECK_DENY.EXECUTOR_TIMEOUT : CHECK_DENY.EXECUTOR_ERROR,
        msg,
        "FAILED",
      );
    }

    switch (outcome.status) {
      case "DONE": {
        const landed = await done({
          status: "DONE",
          result: capJson(outcome.result ?? null),
        });
        if (!landed) return lostLease();
        return {
          commandId: command.commandId,
          status: "DONE",
          result: outcome.result,
          replayed: false,
        };
      }
      case "REJECTED": {
        // Executor-side boundary refusal — a denial leg, never a
        // failure mark on the step (245-9 audit H-3).
        return fail(outcome.reasonCode, outcome.message);
      }
      case "FAILED": {
        const landed = await done({
          status: "FAILED",
          result: {
            reasonCode: outcome.reasonCode,
            message: sanitizeEcho(outcome.message),
          },
          lastError: `${outcome.reasonCode}: ${sanitizeEcho(outcome.message)}`,
        });
        if (!landed) return lostLease();
        return {
          commandId: command.commandId,
          status: "FAILED",
          reasonCode: outcome.reasonCode,
          message: sanitizeEcho(outcome.message),
          replayed: false,
        };
      }
      case "DEFERRED": {
        const at = Date.parse(outcome.scheduledAt);
        const landed = await requeue({
          scheduledAtMs: Number.isNaN(at) ? null : at,
          lastError: outcome.note,
        });
        if (!landed) return lostLease();
        return {
          commandId: command.commandId,
          status: "PENDING",
          scheduledAtMs: Number.isNaN(at) ? null : at,
          replayed: false,
        };
      }
    }
  });
}
