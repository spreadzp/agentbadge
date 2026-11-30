/**
 * SLICE-245-3 (EPIC-245, D-245-Q2/Q4/Q8): sync dispatch for
 * executable-now commands.
 *
 *   journal.insert (commandId UNIQUE — dedup gate)
 *     → withProcessLock(instanceId)   (D-245-Q4 serialization)
 *     → journal.claim (fenced lease)
 *     → runSystemChecks               (D-245-Q9 ordered series)
 *     → executor (ExecutorPort by stepType)
 *     → journal.complete/reschedule   (every attempt journalled)
 *
 * commandId is the financial-safety anchor: a repeat dispatch
 * resolves the RECORDED result, never re-executes (D-245-Q8).
 */
import type { ExecutionCommand } from "./commands";
import { CHECK_DENY, runSystemChecks } from "./checks";
import { withProcessLock } from "./locks";
import type {
  ConsentPort,
  DelegationPort,
  ExecutorPort,
  ExpectedActorLookup,
  InstancePort,
  JournalEntryView,
  JournalPort,
  PolicyPort,
} from "./ports";
import type { RuntimeWorkflowDefinition } from "./types";

export interface DispatchDeps {
  journal: JournalPort;
  instances: InstancePort;
  /** workflowId+version → definition (code registry lands in 245-4). */
  resolveWorkflow: (
    workflowId: string,
    version: string,
  ) => RuntimeWorkflowDefinition | undefined;
  /** stepType → executor (fail-closed: unresolved → DENY). */
  resolveExecutor: (stepType: string) => ExecutorPort | undefined;
  expectedActor?: ExpectedActorLookup;
  delegation?: DelegationPort;
  consent?: ConsentPort;
  policy?: PolicyPort;
  /** Journal lease identity — distinct per dispatcher (sweeper, ops). */
  leaseOwner?: string;
  /** Claim lease window — must exceed the longest executor run. */
  leaseMs?: number;
  now?: () => number;
}

export type DispatchStatus =
  | "DONE"
  | "FAILED"
  | "DENIED"
  | "PENDING"
  | "IN_FLIGHT"
  | "AWAITING_APPROVAL";

export interface DispatchOutcome {
  commandId: string;
  status: DispatchStatus;
  reasonCode?: string;
  message?: string;
  result?: unknown;
  scheduledAtMs?: number | null;
  /** true → resolved from a pre-existing journal row, never re-executed. */
  replayed: boolean;
}

const DEFAULT_LEASE_MS = 30_000;

const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const bound = (s: string, n = 400): string =>
  s.replace(ECHO_BAD, "").slice(0, n);

const reasonOf = (e: JournalEntryView, fallback = "FAILED"): string => {
  const r = e.result as { reasonCode?: unknown } | null;
  return typeof r?.reasonCode === "string" ? r.reasonCode : fallback;
};

/** Map a pre-existing journal row to the recorded outcome (D-245-Q8). */
function replay(entry: JournalEntryView): DispatchOutcome {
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

export async function dispatch(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const journal = deps.journal;

  // ── dedup gate (D-245-Q8): UNIQUE commandId — a replay resolves
  //    the recorded row BEFORE any lock or executor run.
  const ins = await journal.insert({
    commandId: command.commandId,
    processInstanceId: command.processInstanceId,
    stepId: command.stepId,
    kind: command.kind,
    // The whole command is the row payload — self-describing replay:
    // the sweeper re-parses it into an ExecutionCommand verbatim
    // (journal has no actorRef column; D-245-Q7).
    payload: command,
  });
  if (ins.duplicate) return replay(ins.entry);
  return executeClaimed(command, deps);
}

/**
 * resumeCommand — the sweeper leg (D-245-Q7): drive an ALREADY
 * journalled PENDING row through claim → checks → executor. Skips
 * the insert-dedup gate (the row exists by construction). Caller
 * passes leaseOwner "sweeper" so the lease is attributable.
 */
export async function resumeCommand(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  return executeClaimed(command, deps);
}

/** Shared post-insert leg: lock → fenced claim → checks → executor. */
async function executeClaimed(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const now = deps.now ?? Date.now;
  const journal = deps.journal;
  return withProcessLock(command.processInstanceId, async () => {
    const lease = {
      owner: deps.leaseOwner ?? "dispatch",
      untilMs: now() + (deps.leaseMs ?? DEFAULT_LEASE_MS),
    };
    const claimed = await journal.claim(command.commandId, lease);
    if (!claimed) {
      // A sweeper or a racing dispatch holds the row — honest state.
      return { commandId: command.commandId, status: "IN_FLIGHT", replayed: false };
    }

    const fail = async (
      reasonCode: string,
      message: string,
      status: DispatchStatus = "DENIED",
    ): Promise<DispatchOutcome> => {
      // A refused attempt never executed — journal CANCELLED, not
      // FAILED: execution failures are a different, terminal leg
      // (a DENY must not mark the instance failed).
      await journal.complete(command.commandId, {
        status: status === "FAILED" ? "FAILED" : "CANCELLED",
        result: { reasonCode, message },
        lastError: `${reasonCode}: ${message}`,
      });
      return {
        commandId: command.commandId,
        status,
        reasonCode,
        message: bound(message),
        replayed: false,
      };
    };

    // Single lookups under the lock: instance → workflow → checks.
    const instance = await deps.instances.get(command.processInstanceId);
    const workflow = instance
      ? deps.resolveWorkflow(instance.workflowId, instance.version)
      : undefined;

    const check = await runSystemChecks(command, {
      journal,
      instance,
      workflow,
      expectedActor: deps.expectedActor,
      delegation: deps.delegation,
      consent: deps.consent,
      policy: deps.policy,
      deps: deps as unknown as Record<string, unknown>,
      now,
    });
    if (check.allowed === false) {
      return fail(check.reasonCode, check.message);
    }
    if (check.allowed === "defer") {
      const at = now() + check.deferMs;
      await journal.reschedule(command.commandId, {
        scheduledAtMs: at,
        lastError: check.reasonCode,
      });
      return {
        commandId: command.commandId,
        status: "AWAITING_APPROVAL",
        reasonCode: check.reasonCode,
        message: check.message,
        scheduledAtMs: at,
        replayed: false,
      };
    }

    const executor = deps.resolveExecutor(check.step.stepType);
    if (!executor) {
      return fail(
        CHECK_DENY.EXECUTOR_UNRESOLVED,
        `no executor for stepType "${check.step.stepType}"`,
      );
    }

    let outcome;
    try {
      outcome = await executor.execute(command, {
        now,
        deps: deps as unknown as Record<string, unknown>,
        step: check.step,
      });
    } catch (e) {
      const msg = bound(e instanceof Error ? e.message : String(e));
      return fail(CHECK_DENY.EXECUTOR_ERROR, msg, "FAILED");
    }

    switch (outcome.status) {
      case "DONE":
        await journal.complete(command.commandId, {
          status: "DONE",
          result: outcome.result ?? null,
        });
        return {
          commandId: command.commandId,
          status: "DONE",
          result: outcome.result,
          replayed: false,
        };
      case "FAILED":
        await journal.complete(command.commandId, {
          status: "FAILED",
          result: { reasonCode: outcome.reasonCode, message: outcome.message },
          lastError: `${outcome.reasonCode}: ${outcome.message}`,
        });
        return {
          commandId: command.commandId,
          status: "FAILED",
          reasonCode: outcome.reasonCode,
          message: bound(outcome.message),
          replayed: false,
        };
      case "DEFERRED": {
        const at = Date.parse(outcome.scheduledAt);
        await journal.reschedule(command.commandId, {
          scheduledAtMs: Number.isNaN(at) ? null : at,
          lastError: outcome.note,
        });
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
