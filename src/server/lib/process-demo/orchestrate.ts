/**
 * EPIC-260 / SLICE-260-3 — orchestration: operator-triggered launch,
 * deadline sweep, rework-assignment (D-260-5/13/20).
 *
 * - `launchExecution`: ASSIGNED → provider.start(TaskSpec) → session
 *   row + RUNNING. The adapter call happens OUTSIDE the atomic
 *   section — a network call never holds the write mutex; a lost CAS
 *   afterwards cancels the orphan session.
 * - `sweepExecutions`: per-state deadline policy anchored on
 *   stateEnteredAtMs → typed failure terminals (D-260-13 — never a
 *   silent hang, never a collapsed FAILED). Provider-claimed status
 *   is refreshed via poll; unreachable provider = transient, the
 *   execution is skipped, never penalized for provider downtime.
 * - `reworkExecution`: REVIEW (post-CHANGES_REQUESTED) → new provider
 *   session + REVIEW→RUNNING — same execution, new iteration, new
 *   expected snapshot; never a new hop and never a new payout.
 */

import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoExecutionRow,
  ProcessDemoSessionRow,
} from "@agentbadge/database";

import { executionBranch } from "./evidence-contracts";
import { transitionExecution } from "./lifecycle";
import {
  ALLOWED_AGENT_ACTIONS,
  type LaunchExecutionInput,
  type ProviderAdapter,
  type ReworkExecutionInput,
  type TaskSpec,
} from "./orchestrate-contracts";
import {
  badInput,
  conflict,
  notFound,
  nowOf,
  ProcessDemoError,
  type ProcessDemoDeps,
} from "./service";

// ─── Task spec assembly ───────────────────────────────────────────

async function resolveRepository(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
): Promise<{ repositoryId: number; fullName: string }> {
  const task = await deps.stores.tasks.getById(exec.taskId);
  const specRepo = (task?.spec as { repositoryId?: number } | null)
    ?.repositoryId;
  let repositoryId = typeof specRepo === "number" ? specRepo : null;
  if (repositoryId === null) {
    const active = await deps.stores.repositories.list({ status: "active" });
    if (active.length === 1) repositoryId = active[0]!.repositoryId;
  }
  if (repositoryId === null) {
    throw badInput(
      "no demo repository — task spec lacks repositoryId and the allowlist is not single-active",
    );
  }
  const repo = await deps.stores.repositories.getByRepositoryId(repositoryId);
  if (!repo || repo.status !== "active") {
    throw conflict(
      `repository ${repositoryId} is not in the demo allowlist`,
      "REPO_NOT_ALLOWED",
    );
  }
  return {
    repositoryId,
    fullName: repo.fullName ?? `${repo.owner}/${repo.name}`,
  };
}

async function buildTaskSpec(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
  input: LaunchExecutionInput,
  rework?: TaskSpec["reworkContext"],
): Promise<TaskSpec> {
  const repo = await resolveRepository(exec, deps);
  const task = await deps.stores.tasks.getById(exec.taskId);
  return {
    executionId: exec.id,
    taskId: exec.taskId,
    role: exec.role,
    repositoryId: repo.repositoryId,
    repositoryFullName: repo.fullName,
    branch: executionBranch(exec.id),
    instructions: (task?.spec as { instructions?: unknown } | null)
      ?.instructions,
    ...(input.budget ? { budget: input.budget } : {}),
    allowedActions: [...ALLOWED_AGENT_ACTIONS],
    ...(rework ? { reworkContext: rework } : {}),
  };
}

function adapterOf(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
): ProviderAdapter {
  const adapter = deps.providers?.[exec.provider];
  if (!adapter) {
    throw new ProcessDemoError(
      `no provider adapter for "${exec.provider}" — configure deps.providers`,
      "PROVIDER_UNCONFIGURED",
      503,
    );
  }
  return adapter;
}

// ─── Launch ───────────────────────────────────────────────────────

export interface LaunchResult {
  execution: ProcessDemoExecutionRow;
  session: ProcessDemoSessionRow | null;
  /** adapter start failed after the pre-flight checks — the
   *  execution went AGENT_NOT_STARTED. */
  launchError?: string;
}

export async function launchExecution(
  executionId: string,
  input: LaunchExecutionInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<LaunchResult> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  if (exec.state !== "ASSIGNED") {
    throw conflict(
      `execution ${executionId} is ${exec.state} — launch is from ASSIGNED`,
      "LAUNCH_STATE",
    );
  }
  const adapter = adapterOf(exec, deps);
  const spec = await buildTaskSpec(exec, deps, input);

  let started;
  try {
    started = await adapter.start(spec);
  } catch (err) {
    if (
      err instanceof ProcessDemoError &&
      err.code === "PROVIDER_UNCONFIGURED"
    ) {
      throw err; // operator config error — retryable, no state change
    }
    // Transport/response failure ⇒ the agent never started (typed
    // terminal, D-260-13 — not a silent hang).
    const row = await transitionExecution(
      executionId,
      "AGENT_NOT_STARTED",
      deps,
      operator,
      `provider "${exec.provider}" start failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      execution: row,
      session: null,
      launchError: err instanceof Error ? err.message : String(err),
    };
  }

  const iteration =
    (await deps.stores.sessions.listByExecution(executionId)).length + 1;
  const session = await deps.stores.sessions.create({
    id: randomUUID(),
    executionId,
    iteration,
    provider: exec.provider,
    sessionRef: started.sessionRef,
    status: started.status,
    spec: spec as unknown as JsonValue,
    startedAtMs: nowOf(deps),
    payload: {} as JsonValue,
  });
  if (!session) {
    await adapter.cancel(started.sessionRef).catch(() => undefined);
    throw conflict("session create raced a dedupe key");
  }

  let row: ProcessDemoExecutionRow;
  try {
    row = await transitionExecution(
      executionId,
      "RUNNING",
      deps,
      operator,
      `launched via ${exec.provider} session ${started.sessionRef}`,
    );
  } catch (err) {
    await adapter.cancel(started.sessionRef).catch(() => undefined);
    throw err;
  }
  return { execution: row, session };
}

// ─── Rework (CHANGES_REQUESTED → new iteration, same execution) ──

export interface ReworkResult {
  execution: ProcessDemoExecutionRow;
  session: ProcessDemoSessionRow;
}

export async function reworkExecution(
  executionId: string,
  input: ReworkExecutionInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ReworkResult> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  if (exec.state !== "REVIEW") {
    throw conflict(
      `execution ${executionId} is ${exec.state} — rework is from REVIEW after CHANGES_REQUESTED`,
      "REWORK_STATE",
    );
  }
  const adapter = adapterOf(exec, deps);
  const priorSnapshots = await deps.stores.snapshots.listByExecution(
    executionId,
  );
  const prior = priorSnapshots.at(-1);
  const spec = await buildTaskSpec(exec, deps, {}, {
    iteration: priorSnapshots.length + 1,
    ...(prior
      ? { priorPrNumber: prior.prNumber, priorHeadSha: prior.headSha }
      : {}),
  });

  // Provider must accept the rework BEFORE the state moves — a
  // failed start leaves the execution in REVIEW (operator retries).
  const started = await adapter.start(spec);

  const iteration =
    (await deps.stores.sessions.listByExecution(executionId)).length + 1;
  const session = await deps.stores.sessions.create({
    id: randomUUID(),
    executionId,
    iteration,
    provider: exec.provider,
    sessionRef: started.sessionRef,
    status: started.status,
    spec: spec as unknown as JsonValue,
    startedAtMs: nowOf(deps),
    payload: { reworkOf: prior?.id ?? null } as JsonValue,
  });
  if (!session) {
    await adapter.cancel(started.sessionRef).catch(() => undefined);
    throw conflict("session create raced a dedupe key");
  }
  let row: ProcessDemoExecutionRow;
  try {
    row = await transitionExecution(
      executionId,
      "RUNNING",
      deps,
      operator,
      `rework assignment: ${input.reason}`,
    );
  } catch (err) {
    await adapter.cancel(started.sessionRef).catch(() => undefined);
    throw err;
  }
  return { execution: row, session };
}

// ─── Submission detection (collector fact, not agent claim) ──────

/** What the collector actually observed for this execution — the
 *  role's deliverable kind: coder → PULL_REQUEST_OPENED, reviewer →
 *  REVIEW_SUBMITTED. Agent-reported PRs mean nothing without a bound
 *  row here (D-260-20.4). */
export async function detectSubmission(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
) {
  const want =
    exec.role === "reviewer" ? "REVIEW_SUBMITTED" : "PULL_REQUEST_OPENED";
  const rows = await deps.stores.evidence.listByExecution(exec.id, {
    kind: want,
  });
  const latest = rows.at(-1) ?? null;
  if (!latest) return null;
  return {
    kind: latest.kind,
    prNumber: latest.prNumber ?? null,
    commitSha: latest.commitSha ?? null,
    actorLogin: latest.actorLogin ?? null,
    actorMatch: latest.actorMatch ?? null,
    url: latest.url ?? null,
    occurredAtMs: latest.occurredAtMs,
  };
}
