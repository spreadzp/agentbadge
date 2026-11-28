/**
 * EPIC-260 / SLICE-260-1 — process-demo lifecycle: assignment→binding
 * and state transitions.
 *
 * - role independence (D-260-11): one ACTIVE assignment per
 *   (task, role) and the same agent may never hold two roles on one
 *   task — coder==reviewer rejects at assignment, not at settle time.
 * - idempotency (D-260-13): assignment replays by idempotencyKey
 *   return the original pair; transitions are CAS-guarded.
 * - canonical replay (D-260-7): emitted events carry deterministic
 *   seq — the SAME transition recomputes the SAME
 *   `ev:{source}:{sourceId}:{seq}` key, so redeliveries dedupe
 *   instead of duplicating. `iteration` counts applied transitions
 *   (HOLD cycles can legitimately repeat a (from,to) pair — without
 *   the bump the second occurrence would seq-collapse).
 * - recipient rebind lives in rebind.ts (D-260-20.2 audit path).
 */

import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoAssignmentRow,
  ProcessDemoExecutionRow,
} from "@agentbadge/database";
import {
  canTransition,
  TASK_ASSIGNED_SEQ,
  transitionSeq,
  TERMINAL_EXECUTION_STATES,
  type AssignmentCreateInput,
  type ExecutionState,
} from "./contracts";
import {
  conflict,
  emitOf,
  notFound,
  nowOf,
  ProcessDemoError,
  requireActiveRegistration,
  rollupTask,
  type ProcessDemoDeps,
} from "./service";

// ─── Assignments + binding ────────────────────────────────────────

export interface AssignmentResult {
  assignment: ProcessDemoAssignmentRow;
  execution: ProcessDemoExecutionRow;
  /** true when the call replayed an existing idempotencyKey. */
  replayed: boolean;
}

/**
 * Operator-authorized assignment → ACTIVE assignment + ASSIGNED
 * execution binding, atomically. Role-independence is enforced here
 * (D-260-11): reject BEFORE any execution record exists.
 */
export async function createAssignment(
  input: AssignmentCreateInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<AssignmentResult> {
  // Idempotent replay (D-260-13): same key + same fields → original pair.
  if (input.idempotencyKey) {
    const prev = await deps.stores.assignments.getByIdempotencyKey(
      input.idempotencyKey,
    );
    if (prev) {
      const same =
        prev.taskId === input.taskId &&
        prev.agentId === input.agentId &&
        prev.role === input.role;
      if (!same) {
        throw conflict(
          "idempotencyKey replayed under different assignment fields",
          "IDEMPOTENCY_CONFLICT",
        );
      }
      const execution = await deps.stores.executions.getByAssignmentId(
        prev.id,
      );
      return { assignment: prev, execution: execution!, replayed: true };
    }
  }

  const task = await deps.stores.tasks.getById(input.taskId);
  if (!task) throw notFound("task");
  if (
    TERMINAL_EXECUTION_STATES.has(task.status as ExecutionState) ||
    task.status === "PARTIALLY_SETTLED"
  ) {
    throw conflict(`task ${task.id} is ${task.status} — no new assignments`);
  }

  const agent = await deps.stores.agents.getByAgentId(input.agentId);
  if (!agent) {
    throw new ProcessDemoError(
      `agent ${input.agentId} has no demo profile — register it first`,
      "AGENT_NOT_REGISTERED",
      403,
    );
  }
  if (agent.status !== "active") {
    throw new ProcessDemoError(
      `agent ${input.agentId} is ${agent.status}`,
      "AGENT_NOT_ACTIVE",
      403,
    );
  }
  // Re-check platform integrity — a registration revoked after the
  // demo profile was created still blocks assignment (D-260-9).
  await requireActiveRegistration(input.agentId, deps);

  // S9/M12: the emit fires AFTER commit — an emit inside the atomic
  // leaves a phantom ledger row if the tx rolls back.
  const created = await deps.stores.atomic(async (s) => {
    // D-260-11: one ACTIVE per (task, role).
    if (await s.assignments.findActive(input.taskId, input.role)) {
      throw conflict(
        `task ${input.taskId} already has an ACTIVE ${input.role}`,
        "ROLE_OCCUPIED",
      );
    }
    // Same agent may never hold two roles on one task (coder==reviewer
    // reject — the AC case). S8/H3: identity-level too — two agentIds
    // can share one GH login, so compare the bound githubIdentity of
    // every ACTIVE execution on the task, not just agentId.
    const held = await s.assignments.listActiveByTaskAgent(
      input.taskId,
      input.agentId,
    );
    if (held.length > 0) {
      throw conflict(
        `agent already holds ACTIVE role ${held[0]!.role} on this task — role independence violated`,
        "ROLE_CONFLICT",
      );
    }
    const taskExecs = await s.executions.listByTask(input.taskId);
    const clash = taskExecs.find(
      (e) =>
        !TERMINAL_EXECUTION_STATES.has(e.state as ExecutionState) &&
        e.githubIdentity.toLowerCase() === agent.githubIdentity.toLowerCase(),
    );
    if (clash) {
      throw conflict(
        `GitHub identity ${agent.githubIdentity} is already bound as ${clash.role} on this task — one identity, one role`,
        "ROLE_CONFLICT",
      );
    }

    const assignment = await s.assignments.create({
      id: randomUUID(),
      taskId: input.taskId,
      agentId: input.agentId,
      role: input.role,
      assignedBy: operator,
      assignedAtMs: nowOf(deps),
      status: "ACTIVE",
      idempotencyKey: input.idempotencyKey ?? null,
      payload: (input.payload ?? {}) as JsonValue,
    });
    if (!assignment) throw conflict("assignment create raced a dedupe key");

    // Binding snapshot (D-260-6): profile fields copied, never re-fetched.
    const execution = await s.executions.create({
      id: randomUUID(),
      taskId: input.taskId,
      assignmentId: assignment.id,
      agentId: input.agentId,
      role: input.role,
      provider: agent.provider,
      runtime: agent.runtime,
      githubIdentity: agent.githubIdentity,
      assignedWallet: agent.payoutWallet,
      state: "ASSIGNED",
      createdAtMs: nowOf(deps),
      payload: { bindingOf: assignment.id },
    });
    if (!execution) throw conflict("execution create raced a dedupe key");

    // Task rollup: first binding opens the task.
    if (task.status === "OPEN") {
      await s.tasks.applyStatus(task.id, "OPEN", "IN_PROGRESS");
    }
    return { assignment, execution, replayed: false };
  });
  emitOf(
    deps,
    created.execution,
    TASK_ASSIGNED_SEQ,
    "work_offer",
    {
      taskRef: input.taskId,
      terms: {
        demoEvent: "TASK_ASSIGNED",
        assignmentId: created.assignment.id,
        executionId: created.execution.id,
        role: input.role,
        assignedWallet: created.execution.assignedWallet,
      },
    },
    operator,
  );
  return created;
}

// ─── Transitions ──────────────────────────────────────────────────

export async function transitionExecution(
  executionId: string,
  to: ExecutionState,
  deps: ProcessDemoDeps,
  operator: string,
  reason?: string | null,
): Promise<ProcessDemoExecutionRow> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  const from = exec.state as ExecutionState;
  if (!canTransition(from, to)) {
    throw conflict(
      `execution ${executionId}: ${from} → ${to} is not a legal transition`,
      "INVALID_TRANSITION",
    );
  }
  const atMs = nowOf(deps);
  const iteration = (exec.iteration ?? 1) + 1;
  const row = await deps.stores.executions.applyState(
    executionId,
    from,
    to,
    {
      stateReason: reason ?? null,
      iteration,
      stateEnteredAtMs: atMs,
      ...(to === "RUNNING" ? { startedAtMs: atMs } : {}),
      ...(to === "SUBMITTED" ? { submittedAtMs: atMs } : {}),
      ...(TERMINAL_EXECUTION_STATES.has(to) ? { closedAtMs: atMs } : {}),
    },
  );
  if (!row) {
    throw conflict(`execution ${executionId} transitioned concurrently`);
  }
  await rollupTask(exec.taskId, deps);
  const seq = transitionSeq(iteration, from, to);
  if (to === "RUNNING" && from === "REVIEW") {
    // CHANGES_REQUESTED → rework: same execution, new iteration —
    // re-offer, never a new hop and never a new payout (S3).
    emitOf(
      deps,
      exec,
      seq,
      "work_offer",
      {
        taskRef: exec.taskId,
        terms: {
          demoEvent: "REWORK_ASSIGNMENT",
          executionId,
          iteration,
          role: exec.role,
        },
      },
      operator,
    );
  } else if (to === "RUNNING") {
    emitOf(
      deps,
      exec,
      seq,
      "work_accept",
      {
        offerRef: exec.assignmentId,
        taskRef: exec.taskId,
        terms: { demoEvent: "AGENT_STARTED", role: exec.role },
      },
      operator,
    );
  } else if (to === "ACCEPTED" || to === "REJECTED") {
    emitOf(
      deps,
      exec,
      seq,
      "verify",
      {
        taskRef: exec.taskId,
        outcome: to === "ACCEPTED" ? "pass" : "fail",
        reasonCodes: [`EXECUTION_${to}`],
      },
      operator,
    );
  }
  return row;
}
