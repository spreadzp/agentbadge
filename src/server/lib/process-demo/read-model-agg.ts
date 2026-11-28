/**
 * EPIC-260 / SLICE-260-6 — project / agents / showcase aggregates +
 * the reconcile job (D-260-18, G23/G24).
 *
 * Two derivation paths stay honest: the served views (path A) sum
 * per-task economics + CONFIRMED obligations per bound execution;
 * `reconcileDemo` re-derives the same numbers from raw store rows
 * (path B) and reports every drift — the aggregate is only as true
 * as that list.
 *
 * Exported `*View` builders take `stores` explicitly — callers inside
 * an `atomic` scope pass the tx-bound bundle (atomic is NOT
 * reentrant: in-mem is a promise mutex, PG a transaction).
 */
import type { ProcessDemoAgentRow } from "@agentbadge/database";

import { sumUsdc } from "./economics-contracts";
import { taskEconomics } from "./economics";
import { assembleTaskView } from "./read-model";
import { usageTotals } from "./metering";
import type { ProcessDemoDeps } from "./service";
import type {
  DemoAgentCard,
  DemoProjectView,
  DemoReconcileReport,
  DemoShowcaseView,
} from "./read-model-contracts";

const FAILED_OR_HELD = new Set([
  "HOLD",
  "REJECTED",
  "CANCELLED",
  "PARTIALLY_FAILED",
]);

type Stores = ProcessDemoDeps["stores"];

// ─── Project aggregate ──────────────────────────────────────────

export async function projectView(
  stores: Stores,
  deps: ProcessDemoDeps,
  projectId?: string,
): Promise<DemoProjectView> {
  const tasks = await stores.tasks.list(projectId ? { projectId } : {});
  const byStatus: Record<string, number> = {};
  let estimatedTotal = "0";
  let escrowedTotal = "0";
  let settledTotal = "0";
  let refundedTotal = "0";
  let pendingTotal = "0";
  let actualPaidTotal = "0";
  let estimatedTokensTotal = 0;
  let usedTokensTotal = 0;
  const taskRows: DemoProjectView["tasks"] = [];

  for (const t of tasks) {
    byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    const econ = await taskEconomics(t.id, { ...deps, stores });
    const execs = await stores.executions.listByTask(t.id);
    let taskEstimatedTokens: number | null = null;
    let taskUsedTokens = 0;
    for (const e of execs) {
      const slice = await stores.sliceEstimates.latestByExecution(
        e.id,
      );
      if (slice) {
        taskEstimatedTokens =
          (taskEstimatedTokens ?? 0) +
          slice.estimatedInputTokens +
          slice.estimatedOutputTokens;
      }
      taskUsedTokens += usageTotals(
        await stores.usage.listByExecution(e.id),
      ).usedTokens;
    }
    estimatedTotal = sumUsdc([
      estimatedTotal,
      econ.payment.estimated?.total ?? "0",
    ]);
    escrowedTotal = sumUsdc([escrowedTotal, econ.payment.escrowed]);
    settledTotal = sumUsdc([settledTotal, econ.payment.settled]);
    refundedTotal = sumUsdc([refundedTotal, econ.payment.refunded]);
    actualPaidTotal = sumUsdc([actualPaidTotal, econ.payment.actualPaid]);
    // Pending = escrowed holds not yet released or reclaimed.
    pendingTotal = sumUsdc([pendingTotal, econ.payment.escrowed]);
    estimatedTokensTotal += taskEstimatedTokens ?? 0;
    usedTokensTotal += taskUsedTokens;
    taskRows.push({
      taskId: t.id,
      status: t.status,
      estimated: econ.payment.estimated?.total ?? null,
      actualPaid: econ.payment.actualPaid,
      deltaPct: econ.payment.deltaPct,
      usedTokens: taskUsedTokens,
      estimatedTokens: taskEstimatedTokens,
    });
  }

  const projectIds = [...new Set(tasks.map((t) => t.projectId))];
  return {
    projectId:
      projectId ?? (projectIds.length === 1 ? projectIds[0]! : "*"),
    tasksTotal: tasks.length,
    tasksByStatus: byStatus,
    failedOrHeldTasks: tasks.filter((t) =>
      FAILED_OR_HELD.has(t.status),
    ).length,
    partiallySettledTasks: byStatus.PARTIALLY_SETTLED ?? 0,
    settledTasks: byStatus.SETTLED ?? 0,
    estimatedTotal,
    escrowedTotal,
    settledTotal,
    refundedTotal,
    pendingTotal,
    actualPaidTotal,
    estimatedTokensTotal,
    usedTokensTotal,
    tasks: taskRows,
  };
}

export async function buildProjectView(
  deps: ProcessDemoDeps,
  projectId?: string,
): Promise<DemoProjectView> {
  return deps.stores.atomic((stores) =>
    projectView(stores, deps, projectId),
  );
}

// ─── Agents view (provenance cards + earnings) ──────────────────

async function agentCard(
  a: ProcessDemoAgentRow,
  deps: ProcessDemoDeps,
  stores: Stores,
): Promise<DemoAgentCard> {
  const execs = await stores.executions.listByAgent(a.agentId);
  const obligations = (
    await Promise.all(
      [...new Set(execs.map((e) => e.taskId))].map((taskId) =>
        stores.obligations.listByTask(taskId),
      ),
    )
  )
    .flat()
    .filter((o) => execs.some((e) => e.id === o.executionId));
  const currency = obligations[0]?.currency ?? "USDC";
  const sumWhere = (f: (o: (typeof obligations)[0]) => boolean) =>
    sumUsdc(obligations.filter(f).map((o) => o.amount));
  const settled = sumWhere((o) => o.status === "CONFIRMED");
  const refunded = sumWhere((o) => o.status === "RECLAIMED");
  const pending = sumWhere(
    (o) => o.status !== "CONFIRMED" && o.status !== "RECLAIMED",
  );
  return {
    agentId: a.agentId,
    provider: a.provider,
    runtime: a.runtime ?? null,
    githubIdentity: a.githubIdentity,
    // The BOUND wallet that payments target (execution snapshot).
    wallet: execs.at(-1)?.assignedWallet ?? a.payoutWallet ?? null,
    executions: execs.map((e) => ({
      executionId: e.id,
      taskId: e.taskId,
      role: e.role,
      state: e.state,
      iteration: e.iteration ?? 1,
    })),
    earnings: { currency, settled, pending, refunded },
  };
}

export async function agentsView(
  stores: Stores,
  deps: ProcessDemoDeps,
): Promise<DemoAgentCard[]> {
  const agents = await stores.agents.list({});
  const out: DemoAgentCard[] = [];
  for (const a of agents) {
    out.push(await agentCard(a, deps, stores));
  }
  return out;
}

export async function buildAgentsView(
  deps: ProcessDemoDeps,
): Promise<DemoAgentCard[]> {
  return deps.stores.atomic((stores) => agentsView(stores, deps));
}

// ─── Showcase (canonical run) ────────────────────────────────────

export async function buildShowcaseView(
  deps: ProcessDemoDeps,
  canonicalTaskId?: string,
): Promise<DemoShowcaseView> {
  return deps.stores.atomic(async (stores) => {
    let task = canonicalTaskId
      ? await stores.tasks.getById(canonicalTaskId)
      : null;
    let canonical = Boolean(canonicalTaskId && task);
    if (!task) {
      const all = await stores.tasks.list({});
      task =
        [...all].sort((a, b) => b.createdAtMs - a.createdAtMs)[0] ??
        null;
      canonical = false;
    }
    if (!task) return { taskId: null, canonical: false, view: null };
    return {
      taskId: task.id,
      canonical,
      view: await assembleTaskView(task, deps, stores),
    };
  });
}

// ─── Reconcile (G23/G24 — aggregate vs task-level records) ──────

export async function reconcileDemo(
  deps: ProcessDemoDeps,
): Promise<DemoReconcileReport> {
  return deps.stores.atomic(async (stores) => {
    const tasks = await stores.tasks.list({});
    const checks: {
      name: string;
      expected: string;
      actual: string;
      match: boolean;
    }[] = [];
    const push = (name: string, expected: string, actual: string) =>
      checks.push({ name, expected, actual, match: expected === actual });

    // G23 — project totals (path A = taskEconomics sum) vs raw
    // obligation/estimate sums (path B).
    const project = await projectView(stores, deps);
    let rawEstimated = "0";
    let rawSettled = "0";
    let rawRefunded = "0";
    let rawPending = "0";
    const allObligations = [];
    for (const t of tasks) {
      const est = await stores.taskEstimates.latestByTask(t.id);
      if (est) rawEstimated = sumUsdc([rawEstimated, est.total]);
      for (const o of await stores.obligations.listByTask(t.id)) {
        allObligations.push(o);
        if (o.status === "CONFIRMED") {
          rawSettled = sumUsdc([rawSettled, o.amount]);
        } else if (o.status === "RECLAIMED") {
          rawRefunded = sumUsdc([rawRefunded, o.amount]);
        } else if (o.escrowState === "held") {
          rawPending = sumUsdc([rawPending, o.amount]);
        }
      }
    }
    push("project.estimatedTotal", rawEstimated, project.estimatedTotal);
    push("project.settledTotal", rawSettled, project.settledTotal);
    push("project.refundedTotal", rawRefunded, project.refundedTotal);
    push("project.pendingTotal", rawPending, project.pendingTotal);

    // G24 — per-agent settled earnings vs per-agent CONFIRMED
    // obligation sums (by bound execution).
    const agents = await agentsView(stores, deps);
    for (const card of agents) {
      const execIds = new Set(
        card.executions.map((e) => e.executionId),
      );
      const expected = sumUsdc(
        allObligations
          .filter(
            (o) =>
              o.status === "CONFIRMED" && execIds.has(o.executionId),
          )
          .map((o) => o.amount),
      );
      push(
        `agent.${card.agentId}.settled`,
        expected,
        card.earnings.settled,
      );
    }
    return {
      ok: checks.every((c) => c.match),
      checkedAtMs: (deps.now ?? Date.now)(),
      checks,
    };
  });
}
