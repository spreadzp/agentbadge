/**
 * EPIC-260 / SLICE-260-5 — resource metering (D-260-17).
 *
 * Usage facts are append-only rows keyed (executionId, operationId) —
 * a re-reported operation replays, never double-counts. Token
 * categories NEVER collapse (G35/G36): input/output/cached/reasoning
 * stay separate columns end-to-end; the budget basis is only
 * input+output (cached/reasoning are provider subsets of them).
 *
 * Budget signals fire once per (execution, estimate-version, kind) —
 * a new SliceEstimate version (the operator-approved budget bump)
 * opens a new epoch. Signals are recorded facts, never automatic
 * penalties and never automatic payments (G38–G40).
 */
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoBudgetEventRow,
  ProcessDemoOverrunRow,
  ProcessDemoUsageRow,
} from "@agentbadge/database";

import {
  deriveBudgetSignal,
  pctBasisPoints,
  type BudgetSignal,
  type OverrunInput,
  type UsageInput,
} from "./economics-contracts";
import { badInput, notFound, nowOf, type ProcessDemoDeps } from "./service";

// ─── Totals ───────────────────────────────────────────────────────

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  /** Budget basis: input+output only (G35/G36). */
  usedTokens: number;
}

export function usageTotals(rows: ProcessDemoUsageRow[]): UsageTotals {
  const t = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };
  for (const r of rows) {
    t.inputTokens += r.inputTokens ?? 0;
    t.outputTokens += r.outputTokens ?? 0;
    t.cachedInputTokens += r.cachedInputTokens ?? 0;
    t.reasoningTokens += r.reasoningTokens ?? 0;
  }
  return { ...t, usedTokens: t.inputTokens + t.outputTokens };
}

// ─── Record usage ─────────────────────────────────────────────────

export interface UsageResult {
  usage: ProcessDemoUsageRow;
  replayed: boolean;
  totals: UsageTotals;
  estimateVersion: number | null;
  budgetSignal: BudgetSignal | "NO_ESTIMATE";
  /** Newly-recorded crossing events (empty on replay). */
  events: ProcessDemoBudgetEventRow[];
}

export async function recordUsage(
  executionId: string,
  input: UsageInput,
  deps: ProcessDemoDeps,
  _operator: string,
): Promise<UsageResult> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");

  let replayed = false;
  let usage = await deps.stores.usage.create({
    id: randomUUID(),
    executionId,
    operationId: input.operationId,
    inputTokens: input.inputTokens ?? null,
    outputTokens: input.outputTokens ?? null,
    cachedInputTokens: input.cachedInputTokens ?? null,
    reasoningTokens: input.reasoningTokens ?? null,
    source: input.source,
    provider: input.provider ?? exec.provider,
    model: input.model ?? null,
    recordedAtMs: input.recordedAtMs ?? nowOf(deps),
    payload: (input.payload ?? {}) as JsonValue,
  });
  if (!usage) {
    // (executionId, operationId) replay — the original fact wins.
    usage = await deps.stores.usage.getByOperation(
      executionId,
      input.operationId,
    );
    if (!usage) throw badInput("usage record raced a dedupe key");
    replayed = true;
  }

  const rows = await deps.stores.usage.listByExecution(executionId);
  const totals = usageTotals(rows);
  const slice =
    await deps.stores.sliceEstimates.latestByExecution(executionId);
  if (!slice) {
    return {
      usage,
      replayed,
      totals,
      estimateVersion: null,
      budgetSignal: "NO_ESTIMATE",
      events: [],
    };
  }
  const budgetTokens =
    slice.estimatedInputTokens + slice.estimatedOutputTokens;
  const signal = deriveBudgetSignal(totals.usedTokens, budgetTokens);
  const events: ProcessDemoBudgetEventRow[] = [];
  // Record each band at or below the current signal — a single usage
  // row can jump straight past WARNING into EXHAUSTED and both
  // crossings still land as facts.
  const kinds =
    signal === "BUDGET_EXHAUSTED"
      ? (["BUDGET_WARNING", "BUDGET_EXHAUSTED"] as const)
      : signal === "BUDGET_WARNING"
        ? (["BUDGET_WARNING"] as const)
        : [];
  for (const kind of kinds) {
    const evt = await deps.stores.budgetEvents.create({
      id: randomUUID(),
      executionId,
      taskId: exec.taskId,
      estimateVersion: slice.version,
      kind,
      usedTokens: totals.usedTokens,
      budgetTokens,
      pctBp: pctBasisPoints(totals.usedTokens, budgetTokens),
      atMs: nowOf(deps),
      payload: {} as JsonValue,
    });
    if (evt) events.push(evt);
  }
  return {
    usage,
    replayed,
    totals,
    estimateVersion: slice.version,
    budgetSignal: signal,
    events,
  };
}

// ─── Read ─────────────────────────────────────────────────────────

export interface ExecutionUsageView {
  rows: ProcessDemoUsageRow[];
  totals: UsageTotals;
  estimateVersion: number | null;
  budgetTokens: number | null;
  budgetSignal: BudgetSignal | "NO_ESTIMATE";
  events: ProcessDemoBudgetEventRow[];
  classification: ProcessDemoOverrunRow | null;
}

export async function executionUsage(
  executionId: string,
  deps: ProcessDemoDeps,
): Promise<ExecutionUsageView> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  const rows = await deps.stores.usage.listByExecution(executionId);
  const totals = usageTotals(rows);
  const slice =
    await deps.stores.sliceEstimates.latestByExecution(executionId);
  const events = await deps.stores.budgetEvents.listByExecution(executionId);
  const classification =
    await deps.stores.overruns.latestByExecution(executionId);
  const budgetTokens = slice
    ? slice.estimatedInputTokens + slice.estimatedOutputTokens
    : null;
  return {
    rows,
    totals,
    estimateVersion: slice?.version ?? null,
    budgetTokens,
    budgetSignal:
      budgetTokens === null
        ? "NO_ESTIMATE"
        : deriveBudgetSignal(totals.usedTokens, budgetTokens),
    events,
    classification,
  };
}

// ─── Overrun classification (operator verdict, G39/G40) ───────────

export async function classifyOverrun(
  executionId: string,
  input: OverrunInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ProcessDemoOverrunRow> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  const rows = await deps.stores.usage.listByExecution(executionId);
  const totals = usageTotals(rows);
  const slice =
    await deps.stores.sliceEstimates.latestByExecution(executionId);
  if (!slice) {
    // S8 nit: no estimate ⇒ budget would be 0 ⇒ ANY usage looks like
    // an overrun. Classification needs a real baseline.
    throw badInput(
      `execution ${executionId} has no SliceEstimate — overruns classify against a budget, not a vacuum`,
    );
  }
  const budgetTokens =
    slice.estimatedInputTokens + slice.estimatedOutputTokens;
  if (totals.usedTokens <= budgetTokens) {
    // Classifying a non-existent overrun invents a problem —
    // the reason vocabulary exists for actual variance only.
    throw badInput(
      `execution ${executionId} used ${totals.usedTokens}/${budgetTokens} tokens — no overrun to classify`,
    );
  }
  const row = await deps.stores.overruns.create({
    id: randomUUID(),
    executionId,
    reason: input.reason,
    notes: input.notes ?? null,
    classifiedBy: operator,
    usedTokens: totals.usedTokens,
    budgetTokens,
    atMs: nowOf(deps),
    payload: (input.payload ?? {}) as JsonValue,
  });
  if (!row) throw badInput("overrun classification raced — retry");
  return row;
}
