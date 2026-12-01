/**
 * SLICE-245-3 (EPIC-245, D-245-Q2/Q4/Q8): sync dispatch for
 * executable-now commands.
 *
 *   parseExecutionCommand (bounded reject) → journal.insert
 *     (commandId UNIQUE — dedup gate) → replay-compare on duplicate
 *     (audit M-2: same id, different command → REPLAY_MISMATCH)
 *     → executeClaimed (dispatch-exec.ts): lock → fenced claim →
 *       checks → executor → fenced complete/reschedule
 *
 * Trust boundary (audit C-1): `dispatch()` refuses system kinds —
 * they are runtime-internal and enter via `dispatchSystem()`, which
 * verifies the deterministic sys: id. commandId is the financial-
 * safety anchor: a repeat dispatch resolves the RECORDED result,
 * never re-executes (D-245-Q8).
 */
import {
  isSystemKind,
  parseExecutionCommand,
  type ExecutionCommand,
} from "./commands";
import { CHECK_DENY } from "./checks";
import { executeClaimed } from "./dispatch-exec";
import { withProcessLock } from "./locks";
import {
  commandMatchesRow,
  denied,
  preInsertAuthorize,
  replay,
} from "./dispatch-replay";
import type {
  ConsentPort,
  DelegationPort,
  ExecutorPort,
  ExpectedActorLookup,
  InstancePort,
  JournalPort,
  PolicyPort,
} from "./ports";
import {
  ActorRefSchema,
  type ActorRef,
  type RuntimeWorkflowDefinition,
} from "./types";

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
  /** Step ownership lookup — REQUIRED for domain commands unless
   *  `allowUnconstrainedActor` (audit C-1: absent is fail-closed). */
  expectedActor?: ExpectedActorLookup;
  allowUnconstrainedActor?: boolean;
  /** Volatile-journal opt-out (R2 M-6 deny-by-default — every
   *  executor without `allowsVolatileJournal` needs durable). */
  allowVolatileJournal?: boolean;
  /** StepType prefixes treated as money paths (actor-wallet required,
   *  timeout-reschedule). Default ["supply-chain."]. */
  moneyStepPrefixes?: readonly string[];
  /** Deployment eip155 chainId (R2 H-1) — wallet matching pins
   *  `eip155:<chainId>`; foreign chains are different identities. */
  runtimeChainId?: number;
  /** Authentication seam — REQUIRED (R3 H-5): dispatch() IGNORES the
   *  caller-asserted actorRef — the verified identity is journalled.
   *  An absent seam must never compile: "optional + trusted callers"
   *  was exactly how forged actorRefs reached the journal. Internal
   *  callers (sweeper resume, dispatchSystem) never invoke it but
   *  must still supply a real implementation. */
  authenticateActor: (
    raw: unknown,
  ) => ActorRef | undefined | Promise<ActorRef | undefined>;
  /**
   * Executor-facing deps record (R3 M-9): executors see ONLY this —
   * the full DispatchDeps (journal, auth seams) never leaks into a
   * domain adapter's deps surface. Default {} — nothing is ambient.
   */
  executorDeps?: Record<string, unknown>;
  delegation?: DelegationPort;
  consent?: ConsentPort;
  policy?: PolicyPort;
  /** Journal lease identity — distinct per dispatcher (sweeper, ops). */
  leaseOwner?: string;
  /** Claim lease window — must exceed executor+check budget. */
  leaseMs?: number;
  /** Hard executor bound — below leaseMs (audit C-2/M-4). */
  executorTimeoutMs?: number;
  now?: () => number;
}

export type DispatchStatus =
  | "DONE"
  | "FAILED"
  | "DENIED"
  | "PENDING"
  | "IN_FLIGHT"
  | "AWAITING_APPROVAL"
  /** Generic requeue (R5 nit): in-flight sibling, orphan grace —
   *  AWAITING_APPROVAL implied a human gate and misread dashboards. */
  | "DEFERRED";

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
  let command = parsed.command;
  if (isSystemKind(command.kind)) {
    return denied(
      id,
      CHECK_DENY.SYSTEM_KIND_EXTERNAL,
      `system kind ${command.kind} is runtime-internal — not accepted at dispatch()`,
    );
  }
  // R2 H-1 + R3 H-5: the seam is REQUIRED — the authenticated
  // identity replaces the caller-asserted actorRef at the public
  // boundary; the JOURNALLED command carries the verified actor, so
  // replays and sweeper resumes can't replay a forged identity. The
  // seam's output is re-validated (R3 H-1): a malformed ref from a
  // buggy seam must not enter the journal.
  const verified = await deps.authenticateActor(raw);
  const verifiedParsed = ActorRefSchema.safeParse(verified);
  if (!verifiedParsed.success) {
    return denied(
      id,
      "ACTOR_UNAUTHENTICATED",
      "no verified actor for this request",
    );
  }
  command = { ...command, actorRef: verifiedParsed.data };
  const journal = deps.journal;

  // Dedup BEFORE the gate (R5 contract fix): a commandId with a row
  // resolves the RECORDED outcome — replay is the financial-safety
  // anchor (D-245-Q8). A same-id DIFFERENT command is a forgery —
  // denied without insert.
  const prior = await journal.getByCommandId(command.commandId);
  if (prior) {
    if (!commandMatchesRow(prior, command)) {
      return denied(
        id,
        CHECK_DENY.REPLAY_MISMATCH,
        `commandId ${command.commandId} is bound to a different command`,
      );
    }
    return replay(prior);
  }

  // Instance existence is proven BEFORE insert (R3 H-3): a command
  // for an unresolvable pid is refused WITHOUT journalling — otherwise
  // malformed pids litter CANCELLED rows into a pid-probing oracle.
  const instance = await deps.instances.get(command.processInstanceId);
  if (!instance) {
    return denied(
      id,
      CHECK_DENY.INSTANCE_NOT_FOUND,
      `no instance ${command.processInstanceId}`,
    );
  }
  // Pre-insert authorization (R4 audit H-2): an actor that can never
  // pass the ownership/cancel-authority leg is denied WITHOUT a
  // journal row — foreign-pid denials can't flood the history window
  // into HISTORY_TRUNCATED. The same verdict re-runs post-insert.
  // History-read + insert under the process lock (R7 M-3): each gate
  // observes every sibling — unlocked, 50 parallel dispatches all
  // read pre-insert history and landed PENDING rows. The atomic unit
  // is [gate → insert]; executeClaimed re-locks on its own claim.
  const staged = await withProcessLock(command.processInstanceId, async () => {
    const gate = await preInsertAuthorize(
      command,
      instance,
      deps,
      deps.resolveWorkflow(instance.workflowId, instance.version),
    );
    if (gate) return { outcome: gate };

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
        return {
          outcome: denied(
            id,
            CHECK_DENY.REPLAY_MISMATCH,
            `commandId ${command.commandId} is bound to a different command`,
          ),
        };
      }
      return { outcome: replay(ins.entry) };
    }
    return {};
  });
  if (staged.outcome) return staged.outcome;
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
  // Same pre-insert existence proof as dispatch() (R3 H-3): a
  // forged sys: command on an unresolvable pid must not litter the
  // journal.
  if (!(await deps.instances.get(command.processInstanceId))) {
    return denied(
      command.commandId,
      CHECK_DENY.INSTANCE_NOT_FOUND,
      `no instance ${command.processInstanceId}`,
    );
  }
  const ins = await deps.journal.insert({
    commandId: command.commandId,
    processInstanceId: command.processInstanceId,
    stepId: command.stepId,
    kind: command.kind,
    payload: command,
  });
  if (ins.duplicate) {
    // Same-id different-command is a forgery even on the internal
    // entry (R2 nit) — the deterministic sys: id already pins
    // (kind,pid,step), the compare also binds payload+actor.
    if (!commandMatchesRow(ins.entry, parsed.command)) {
      return denied(
        command.commandId,
        CHECK_DENY.REPLAY_MISMATCH,
        `sys commandId ${command.commandId} is bound to a different command`,
      );
    }
    return replay(ins.entry);
  }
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
