/**
 * EPIC-260 / SLICE-260-5 — economic model: versioned estimates and
 * the TaskEconomics projection (D-260-15/16).
 *
 * Estimates are INSERT-ONLY, versioned — a change is a new version
 * row carrying a required reason (G26), which doubles as the audit
 * trail for operator-approved budget bumps (G40). "Frozen" is
 * enforced structurally: the stores have no update path.
 *
 * `taskEconomics` is a PROJECTION, not a ledger — the three
 * economies report side-by-side (payment USDC, resource tokens,
 * performance rework) and never merge into one number: actualPaid
 * derives ONLY from confirmed payment obligations (D-260-16).
 */
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoSliceEstimateRow,
  ProcessDemoTaskEstimateRow,
} from "@agentbadge/database";

import {
  deriveBudgetSignal,
  subUsdc,
  sumUsdc,
  type SliceEstimateInput,
  type TaskEstimateInput,
} from "./economics-contracts";
import { usageTotals } from "./metering";
import { usdcToAtomic } from "./settlement-contracts";
import { badInput, notFound, nowOf, type ProcessDemoDeps } from "./service";

// ─── TaskEstimate (money — versioned, insert-only) ────────────────

export interface EstimateResult<T> {
  current: T | null;
  versions: T[];
}

export async function setTaskEstimate(
  taskId: string,
  input: TaskEstimateInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ProcessDemoTaskEstimateRow> {
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) throw notFound("task");
  const latest = await deps.stores.taskEstimates.latestByTask(taskId);
  if (latest && !input.reason) {
    throw badInput(
      `task ${taskId} is at estimate v${latest.version} — a revision requires a reason (G26)`,
    );
  }
  const row = await deps.stores.taskEstimates.create({
    id: randomUUID(),
    taskId,
    version: (latest?.version ?? 0) + 1,
    currency: input.currency,
    total: input.total,
    roleBudgets: input.roleBudgets as unknown as JsonValue,
    includedReworkIterations: input.includedReworkIterations,
    reason: input.reason ?? null,
    createdBy: operator,
    createdAtMs: nowOf(deps),
    payload: (input.payload ?? {}) as JsonValue,
  });
  if (!row) throw badInput("estimate version raced — retry");
  return row;
}

export async function getTaskEstimates(
  taskId: string,
  deps: ProcessDemoDeps,
): Promise<EstimateResult<ProcessDemoTaskEstimateRow>> {
  const versions = await deps.stores.taskEstimates.listByTask(taskId);
  return { current: versions.at(-1) ?? null, versions };
}

// ─── SliceEstimate (tokens — versioned, insert-only) ──────────────

export async function setSliceEstimate(
  executionId: string,
  input: SliceEstimateInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ProcessDemoSliceEstimateRow> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  const latest =
    await deps.stores.sliceEstimates.latestByExecution(executionId);
  if (latest && !input.reason) {
    throw badInput(
      `execution ${executionId} is at estimate v${latest.version} — extra budget needs a reason (operator approval, G40)`,
    );
  }
  const row = await deps.stores.sliceEstimates.create({
    id: randomUUID(),
    executionId,
    taskId: exec.taskId,
    role: exec.role,
    version: (latest?.version ?? 0) + 1,
    complexityEstimate: input.complexityEstimate ?? null,
    roleRequirement: input.roleRequirement,
    estimatedInputTokens: input.estimatedInputTokens,
    estimatedOutputTokens: input.estimatedOutputTokens,
    rewardAmount: input.reward.amount,
    rewardCurrency: input.reward.currency,
    estimationVersion: input.estimationVersion,
    reason: input.reason ?? null,
    createdBy: operator,
    createdAtMs: nowOf(deps),
    payload: (input.payload ?? {}) as JsonValue,
  });
  if (!row) throw badInput("estimate version raced — retry");
  return row;
}

export async function getSliceEstimates(
  executionId: string,
  deps: ProcessDemoDeps,
): Promise<EstimateResult<ProcessDemoSliceEstimateRow>> {
  const versions =
    await deps.stores.sliceEstimates.listByExecution(executionId);
  return { current: versions.at(-1) ?? null, versions };
}

// ─── TaskEconomics projection (D-260-15/16) ───────────────────────

/** Coder reworks consumed = provider sessions beyond the first. */
export async function reworksUsed(
  executionId: string,
  deps: ProcessDemoDeps,
): Promise<number> {
  const sessions = await deps.stores.sessions.listByExecution(executionId);
  return Math.max(0, sessions.length - 1);
}

export async function taskEconomics(taskId: string, deps: ProcessDemoDeps) {
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) throw notFound("task");
  const estimate = await deps.stores.taskEstimates.latestByTask(taskId);
  const versions = await deps.stores.taskEstimates.listByTask(taskId);
  const execs = await deps.stores.executions.listByTask(taskId);
  const obligations = await deps.stores.obligations.listByTask(taskId);
  const budgetEvents = await deps.stores.budgetEvents.listByTask(taskId);

  // Version live when the task first launched (estimate-at-start view).
  const firstStart = execs
    .map((e) => e.startedAtMs)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b)[0];
  const estimateAtLaunch =
    firstStart === undefined
      ? null
      : (versions.filter((v) => v.createdAtMs <= firstStart).at(-1)
          ?.version ?? null);

  const sumWhere = (pred: (o: (typeof obligations)[0]) => boolean) =>
    sumUsdc(obligations.filter(pred).map((o) => o.amount));
  const escrowed = sumWhere((o) => o.escrowState === "held");
  const settled = sumWhere((o) => o.status === "CONFIRMED");
  const refunded = sumWhere((o) => o.status === "RECLAIMED");
  const actualPaid = settled; // confirmed payments ONLY — never tokens
  const delta = estimate ? subUsdc(actualPaid, estimate.total) : null;
  const deltaPct = (() => {
    if (!estimate || usdcToAtomic(estimate.total) === 0n) return "N/A";
    const bp =
      Number(
        (usdcToAtomic(actualPaid) - usdcToAtomic(estimate.total)) * 10000n,
      ) / Number(usdcToAtomic(estimate.total));
    return `${(bp / 100).toFixed(2)}%`;
  })();

  const resource = await Promise.all(
    execs.map(async (e) => {
      const slice = await deps.stores.sliceEstimates.latestByExecution(e.id);
      const rows = await deps.stores.usage.listByExecution(e.id);
      const totals = usageTotals(rows);
      const overrun = await deps.stores.overruns.latestByExecution(e.id);
      const budgetTokens = slice
        ? slice.estimatedInputTokens + slice.estimatedOutputTokens
        : null;
      return {
        executionId: e.id,
        role: e.role,
        iteration: e.iteration,
        estimate: slice
          ? {
              version: slice.version,
              estimatedInputTokens: slice.estimatedInputTokens,
              estimatedOutputTokens: slice.estimatedOutputTokens,
              estimationVersion: slice.estimationVersion,
            }
          : null,
        usage: totals,
        budgetTokens,
        budgetSignal:
          budgetTokens === null
            ? "NO_ESTIMATE"
            : deriveBudgetSignal(totals.usedTokens, budgetTokens),
        overrunReason: overrun?.reason ?? null,
      };
    }),
  );
  const coder = execs.filter((e) => e.role === "coder");
  const reworks = await Promise.all(
    coder.map((e) => reworksUsed(e.id, deps)),
  );
  return {
    taskId,
    // PAYMENT economy — USDC, decimal strings, never floats.
    payment: {
      currency: estimate?.currency ?? "USDC",
      estimated: estimate
        ? {
            version: estimate.version,
            total: estimate.total,
            roleBudgets: estimate.roleBudgets,
            includedReworkIterations: estimate.includedReworkIterations,
          }
        : null,
      estimateAtLaunch,
      estimateVersions: versions.length,
      escrowed,
      settled,
      refunded,
      actualPaid,
      delta,
      deltaPct,
      obligations,
    },
    // RESOURCE economy — tokens, separate columns, never money.
    resource: {
      executions: resource,
      budgetEvents,
    },
    // PERFORMANCE economy — rework rounds vs the included budget.
    performance: {
      rework: {
        includedReworkIterations:
          estimate?.includedReworkIterations ?? null,
        reworksUsed: reworks.length ? Math.max(...reworks) : 0,
      },
    },
  };
}
