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
import { claimCommandRow } from "./dispatch-claim";
import { withProcessLock } from "./locks";
import { markOrphanLive, ORPHAN_GRACE_MS, orphanLiveUntil } from "./orphans";
import { CHECK_BUDGET_MS, MONEY_ATTEMPT_MAX, preExecLeg } from "./dispatch-preexec";
import { deepFreeze } from "./workflows/registry";
import type { DispatchDeps, DispatchOutcome } from "./dispatch";
import { applyOutcome } from "./dispatch-outcome";
import type { ExecutionOutcome } from "./ports";

const DEFAULT_EXECUTOR_TIMEOUT_MS = 25_000;

const chainEffectIntentsOf = (result: unknown): unknown[] =>
  typeof result === "object" &&
  result !== null &&
  Array.isArray((result as { chainEffects?: unknown }).chainEffects)
    ? [...(result as { chainEffects: unknown[] }).chainEffects]
    : [];

const mergeChainEffectIntent = (result: unknown, intent: unknown): unknown => {
  const base =
    typeof result === "object" && result !== null
      ? { ...(result as Record<string, unknown>) }
      : {};
  const existing = chainEffectIntentsOf(result);
  const keyOf = (v: unknown): string => {
    if (typeof v !== "object" || v === null) return "";
    const r = v as Record<string, unknown>;
    return `${String(r.operationKey ?? "")}|${String(r.action ?? "")}|${String(r.signedTxHash ?? "")}`;
  };
  const key = keyOf(intent);
  if (key !== "||" && existing.some((v) => keyOf(v) === key)) return base;
  // The journal row is a recovery surface, not an unbounded audit log.
  if (existing.length >= 24) throw new Error("chain effect journal annotation cap exceeded");
  return { ...base, chainEffects: [...existing, intent] };
};

/** Shared post-insert leg: lock → fenced claim → checks → executor. */
export async function executeClaimed(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const now = deps.now ?? Date.now;
  const journal = deps.journal;
  // The timeout must stay below the orphan grace (R6 M-5): the
  // entry-stamped mark would otherwise expire mid-call and a
  // requeued row could re-enter while the orphan still runs.
  const timeoutMs = Math.min(
    deps.executorTimeoutMs ?? DEFAULT_EXECUTOR_TIMEOUT_MS,
    ORPHAN_GRACE_MS - 1_000,
  );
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
    // R5 M-8: objects crossing the seam/executor boundary are frozen —
    // a mutating adapter could otherwise corrupt the command the row
    // replays from, or the shared deps record, for every later leg.
    command = deepFreeze(c.command);
    const { claimed, ls, lostLease, writeFailed, fail } = c;
    let effectResult: unknown = claimed.result ?? null;
    let instance: Awaited<ReturnType<DispatchDeps["instances"]["get"]>> = null;
    try {
      instance = await deps.instances.get(command.processInstanceId);
    } catch {
      // Instance read threw — the row stays RUNNING under our lease;
      // the sweep legs recover it. Honest state, no strand (R2 M-3).
      return { commandId: command.commandId, status: "IN_FLIGHT", replayed: false };
    }
    if (instance) deepFreeze(instance);

    // Single lookups under the lock: instance → workflow → checks.
    const workflow = instance
      ? deps.resolveWorkflow(instance.workflowId, instance.version)
      : undefined;
    if (workflow) deepFreeze(workflow);
    // Curated deps record shared by seams AND executors (R3 M-9,
    // R4 M-5): caller's executorDeps plus kernel-owned fields — which
    // spread LAST so wiring can't shadow them. Journal + auth seams
    // never reach a domain seam's or executor's deps surface.
    // R5 M-8: the RECORD is frozen (shape pinned) — the services
    // inside stay live; deep-freezing a store's internals would be
    // invasive.
    const sharedDeps = Object.freeze({
      ...(deps.executorDeps ?? {}),
      instances: deps.instances,
      resolveWorkflow: deps.resolveWorkflow,
    }) as Record<string, unknown>;

    // Pre-executor block (dispatch-preexec.ts): checks → verdict
    // mapping → step/executor resolution → volatile guard → money cap.
    const p = await preExecLeg({
      command,
      work: c,
      deps,
      journal,
      instance,
      workflow,
      sharedDeps,
      now,
    });
    if ("outcome" in p) return p.outcome;
    const { check, step, executor, money, effectAttempts } = p;

    // Orphan single-flight (R5 H-5): a previous attempt may still be
    // live inside its domain call (timeout orphans can't be
    // cancelled). The row is claimable — the journal can't see the
    // orphan — but a second live call is the double-commit the
    // single-flight leg exists to stop. Defer until the orphan's
    // grace ends; the domain dedups on its own key meanwhile.
    if (money) {
      const orphanUntil = orphanLiveUntil(
        command.processInstanceId,
        command.stepId,
        now(),
      );
      if (orphanUntil !== null) {
        try {
          const landed = await ls.requeue({
            scheduledAtMs: Math.min(orphanUntil, now() + 60_000),
            lastError: "ORPHAN_EFFECT_LIVE",
          });
          if (!landed) return lostLease();
        } catch {
          return writeFailed();
        }
        return {
          commandId: command.commandId,
          status: "DEFERRED",
          reasonCode: "ORPHAN_EFFECT_LIVE",
          message:
            "a previous attempt may still be live in the domain call — deferring",
          scheduledAtMs: Math.min(orphanUntil, now() + 60_000),
          replayed: false,
        };
      }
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

    // Effect marker (R5 M-5): the fenced write lands BEFORE the
    // domain call — the row records "the executor entered" even if
    // the process dies mid-call. A recovered row's effectAttempts
    // then counts real entries, and the marker write failing means
    // our fence is gone (lostLease) — never run unmarked.
    if (money) {
      try {
        const marked = await journal.markEffectBound(
          command.commandId,
          lease,
        );
        if (!marked) return lostLease();
        effectResult = marked.result ?? null;
      } catch {
        // Marker write threw — do NOT execute: an unmarked money call
        // is exactly what the cap cannot bound. The row stays RUNNING
        // under our lease; recovery re-drives it.
        return writeFailed();
      }
      // The attempt is now possibly-orphan until an outcome maps
      // (R5 H-5): mark it live BEFORE the call so a crash mid-call
      // still blocks a concurrent re-entry.
      markOrphanLive(command.processInstanceId, command.stepId, now());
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
        executor.execute(check.executeAs ? deepFreeze(check.executeAs) : command, {
          now,
          deps: sharedDeps,
          step,
          instance: instance ?? undefined,
          // Frozen (R6 nit): the same object is re-read post-call for
          // the executedWallet annotation — an executor mutating it
          // must not rewrite which wallet actually executed.
          matchedWallet: deepFreeze(check.matchedWallet),
          signal: ac.signal,
          attempt: claimed.attempt ?? 1,
          runtimeChainId: deps.runtimeChainId,
          // Step-scoped idempotency key (R4 H-3): forwarded to the
          // executor so a retried/orphaned attempt CAN dedup — but
          // honoring it is the executor's contract, inert in the
          // current impls (the hop jobId is the real anchor).
          idempotencyKey: `${command.processInstanceId}:${command.stepId}`,
          chainEffectIntents: chainEffectIntentsOf(effectResult),
          recordChainEffectIntent: async (intent) => {
            if (!money) return false;
            try {
              const merged = await journal.mergeRunningResult(
                command.commandId,
                lease,
                (result) => mergeChainEffectIntent(result, intent),
              );
              return merged !== null;
            } catch {
              return false;
            }
          },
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
    // The executor call resolved (or threw non-timeout) — the
    // orphan mark clears inside applyOutcome; a timeout leaves it
    // standing (R5 H-5).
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
      attempt: claimed.attempt ?? 1,
      orphanKey:
        money
          ? { pid: command.processInstanceId, stepId: command.stepId }
          : undefined,
      // Retry attribution (R5 M-1): the row records WHICH verified
      // command + wallet actually executed — the RetryStep envelope's
      // own id is not the executed command.
      resultAnnotations: check.executeAs
        ? {
            executedCommandId: check.executeAs.commandId,
            executedWallet: check.matchedWallet?.value,
          }
        : undefined,
      now,
      outcome,
      execError,
      isTimeout: execError instanceof Error && execError.message === "EXECUTOR_TIMEOUT",
      timeoutMs,
    });
  });
}
