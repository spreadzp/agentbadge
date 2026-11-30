/**
 * SLICE-245-3 (EPIC-245, D-245-Q2/Q4/Q8): sync dispatch for
 * executable-now commands.
 *
 *   parseExecutionCommand (bounded reject — 245-9: nothing untrusted
 *     reaches the journal)
 *     → journal.insert (commandId UNIQUE — dedup gate)
 *     → replay-compare on duplicate (audit M-2: same id, different
 *       command → REPLAY_MISMATCH, never a forged replay)
 *     → executeClaimed (dispatch-exec.ts): lock → fenced claim →
 *       checks → executor → fenced complete/reschedule
 *
 * Trust boundary (audit C-1): the PUBLIC entry `dispatch()` refuses
 * system kinds — system commands are runtime-internal and enter via
 * `dispatchSystem()`, which verifies the deterministic sys: id.
 * commandId is the financial-safety anchor: a repeat dispatch
 * resolves the RECORDED result, never re-executes (D-245-Q8).
 */
import {
  isSystemKind,
  parseExecutionCommand,
  type ExecutionCommand,
} from "./commands";
import { CHECK_DENY } from "./checks";
import { executeClaimed } from "./dispatch-exec";
import { sanitizeEcho } from "./text";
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
  /**
   * Step ownership lookup — REQUIRED for domain commands unless
   * `allowUnconstrainedActor` is set (245-9 audit C-1: an absent
   * lookup is fail-closed, not "unconstrained").
   */
  expectedActor?: ExpectedActorLookup;
  allowUnconstrainedActor?: boolean;
  /**
   * Money stepTypes refuse a volatile (in-memory) journal unless
   * `allowVolatileJournal` — a restart would drop dedup state and
   * replay would re-execute (245-9 audit M-10).
   */
  allowVolatileJournal?: boolean;
  /** StepType prefixes treated as money paths for the volatile guard. */
  moneyStepPrefixes?: readonly string[];
  delegation?: DelegationPort;
  consent?: ConsentPort;
  policy?: PolicyPort;
  /** Journal lease identity — distinct per dispatcher (sweeper, ops). */
  leaseOwner?: string;
  /** Claim lease window — must exceed the longest executor run. */
  leaseMs?: number;
  /** Hard executor bound — below leaseMs so a hung executor fails
   *  while its lease is still ours (245-9 audit C-2/M-4). */
  executorTimeoutMs?: number;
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

const canonical = (v: unknown): string => JSON.stringify(sortKeys(v));
const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
};

/**
 * A duplicate insert is a replay ONLY when the incoming command is
 * identical to the recorded one (245-9 audit M-2): same instance,
 * step, kind — and the stored payload IS the original command, so a
 * canonical compare catches a same-id different-args forgery.
 */
function commandMatchesRow(
  entry: JournalEntryView,
  command: ExecutionCommand,
): boolean {
  return (
    entry.processInstanceId === command.processInstanceId &&
    entry.stepId === command.stepId &&
    entry.kind === command.kind &&
    canonical(entry.payload) === canonical(command)
  );
}

const denied = (
  commandId: string,
  code: string,
  message: string,
): DispatchOutcome => ({
  commandId,
  status: "DENIED",
  reasonCode: code,
  message: sanitizeEcho(message),
  replayed: false,
});

/**
 * dispatch — the PUBLIC entry. Parses the command first: an invalid
 * or forged shape is DENIED without touching the journal (245-9
 * audit H-4: insert-before-validate let caller ids squat the sys:
 * namespace). System kinds are refused here entirely — they are
 * runtime-internal (dispatchSystem / sweeper resume).
 */
export async function dispatch(
  raw: unknown,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const parsed = parseExecutionCommand(raw);
  const id =
    typeof raw === "object" && raw !== null
      ? String((raw as { commandId?: unknown }).commandId ?? "")
      : "";
  if (!parsed.ok) {
    return denied(id, parsed.rejection.code, parsed.rejection.message);
  }
  const command = parsed.command;
  if (isSystemKind(command.kind)) {
    return denied(
      id,
      CHECK_DENY.SYSTEM_KIND_EXTERNAL,
      `system kind ${command.kind} is runtime-internal — not accepted at dispatch()`,
    );
  }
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
  if (ins.duplicate) {
    if (!commandMatchesRow(ins.entry, command)) {
      return denied(
        id,
        CHECK_DENY.REPLAY_MISMATCH,
        `commandId ${command.commandId} is bound to a different command`,
      );
    }
    return replay(ins.entry);
  }
  return executeClaimed(command, deps);
}

/**
 * dispatchSystem — the INTERNAL entry for runtime-issued system
 * commands (audit C-1). parseExecutionCommand already verified the
 * deterministic sys: id matches (kind, instance, step); the SYSTEM
 * actor requirement is enforced again in checks.
 */
export async function dispatchSystem(
  command: ExecutionCommand,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const parsed = parseExecutionCommand(command);
  if (!parsed.ok || !isSystemKind(command.kind)) {
    return denied(
      command.commandId,
      CHECK_DENY.SYSTEM_KIND_EXTERNAL,
      "dispatchSystem accepts runtime system commands only",
    );
  }
  const ins = await deps.journal.insert({
    commandId: command.commandId,
    processInstanceId: command.processInstanceId,
    stepId: command.stepId,
    kind: command.kind,
    payload: command,
  });
  if (ins.duplicate) return replay(ins.entry);
  return executeClaimed(parsed.command, deps);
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
