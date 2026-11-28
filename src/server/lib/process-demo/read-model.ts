/**
 * EPIC-260 / SLICE-260-6 — server-side read model (D-260-18): the
 * task-level projection Next.js consumes. A PURE function of the
 * row stores, assembled inside `stores.atomic` (in-mem: serialized
 * mutex; Postgres: one transaction) — a response never mixes two
 * moments in time (snapshot consistency landmine).
 *
 * Whitelist discipline (O5): every emitted field is declared in
 * read-model-contracts — operator principals, session refs, payload
 * blobs and key material never serialize. Regeneration is idempotent
 * by construction (same sources → same payload → same ETag).
 */
import type {
  ProcessDemoObligationRow,
  ProcessDemoTaskRow,
  ProcessDemoVerdictRow,
} from "@agentbadge/database";

import { usageTotals } from "./metering";
import { deriveBudgetSignal } from "./economics-contracts";
import { taskEconomics } from "./economics";
import {
  buildTimeline,
  sanitizeStateReason,
} from "./read-model-timeline";
import { notFound, type ProcessDemoDeps } from "./service";
import type {
  DemoTaskView,
  DemoVerificationView,
} from "./read-model-contracts";

// ─── Settlement axis ─────────────────────────────────────────────

export function settlementStateOf(
  obligations: ProcessDemoObligationRow[],
): DemoTaskView["settlement"]["state"] {
  if (obligations.length === 0) return "not_funded";
  if (obligations.some((o) => o.status === "INCONSISTENT")) {
    return "inconsistent";
  }
  if (obligations.every((o) => o.status === "CONFIRMED")) {
    return "settled";
  }
  if (obligations.every((o) => o.status === "RECLAIMED")) {
    return "reclaimed";
  }
  if (obligations.some((o) => o.status === "CONFIRMED")) {
    return "partially_settled";
  }
  return "funded";
}

// ─── Verification axis ───────────────────────────────────────────

function verificationOf(
  verdicts: ProcessDemoVerdictRow[],
  latestSnapshot:
    | {
        iteration: number;
        prNumber: number;
        headSha: string;
        baseSha: string;
        submittedAtMs: number;
      }
    | undefined,
): DemoVerificationView {
  const sorted = [...verdicts].sort(
    (a, b) => a.decidedAtMs - b.decidedAtMs,
  );
  const latest = sorted.at(-1) ?? null;
  const decided = [...sorted]
    .reverse()
    .find((v) => v.decision === "ACCEPTED" || v.decision === "REJECTED");
  const v = decided ?? latest;
  return {
    state:
      decided === undefined
        ? latest === null
          ? "pending"
          : "hold"
        : decided.decision === "ACCEPTED"
          ? "accepted"
          : "rejected",
    decision: v?.decision ?? null,
    reasonCodes: Array.isArray(v?.reasonCodes)
      ? (v.reasonCodes as string[])
      : [],
    factors: v
      ? {
          reviewerVerdict: v.reviewerVerdict,
          ciVerdict: v.ciVerdict,
          verifierOutcome: v.verifierOutcome,
        }
      : null,
    snapshot: latestSnapshot
      ? {
          iteration: latestSnapshot.iteration,
          prNumber: latestSnapshot.prNumber,
          headSha: latestSnapshot.headSha,
          baseSha: latestSnapshot.baseSha,
          submittedAtMs: latestSnapshot.submittedAtMs,
        }
      : null,
    decidedAtMs: v?.decidedAtMs ?? null,
    signature: v?.signature ?? null,
    signer: v?.signer ?? null,
  };
}

/** Worst-of signal for the task rollup (EXHAUSTED > WARNING > NONE). */
export function worstSignal(signals: string[]): string {
  if (signals.includes("BUDGET_EXHAUSTED")) return "BUDGET_EXHAUSTED";
  if (signals.includes("BUDGET_WARNING")) return "BUDGET_WARNING";
  if (signals.includes("NONE")) return "NONE";
  return "NO_ESTIMATE";
}

// ─── Task view ───────────────────────────────────────────────────

export async function buildTaskView(
  taskId: string,
  deps: ProcessDemoDeps,
): Promise<DemoTaskView> {
  return deps.stores.atomic(async (stores) => {
    const task = await stores.tasks.getById(taskId);
    if (!task) throw notFound("task");
    return assembleTaskView(task, deps, stores);
  });
}

/** Assemble under an already-open atomic scope (project/showcase
 *  reuse the same consistent read). */
export async function assembleTaskView(
  task: ProcessDemoTaskRow,
  deps: ProcessDemoDeps,
  stores: ProcessDemoDeps["stores"],
): Promise<DemoTaskView> {
  const execs = await stores.executions.listByTask(task.id);
  const assignments = await stores.assignments.listByTask(task.id);
  const obligations = await stores.obligations.listByTask(task.id);
  const verdicts = await stores.verdicts.listByTask(task.id);
  const snapshots = await stores.snapshots.listByTask(task.id);
  const budgetEvents = await stores.budgetEvents.listByTask(task.id);
  // Money truth comes from the S5 projection — ONE semantics.
  const econ = await taskEconomics(task.id, { ...deps, stores });

  const spec = task.spec as { instructions?: { goal?: string } } | null;

  const executions = execs.map((e) => ({
    executionId: e.id,
    role: e.role,
    agentId: e.agentId,
    provider: e.provider,
    runtime: e.runtime ?? null,
    githubIdentity: e.githubIdentity,
    wallet: e.assignedWallet,
    state: e.state,
    stateReason: sanitizeStateReason(e.stateReason),
    iteration: e.iteration ?? 1,
    startedAtMs: e.startedAtMs,
    submittedAtMs: e.submittedAtMs,
    closedAtMs: e.closedAtMs,
  }));

  // Resource rollup across execs.
  const tokenTotals = { input: 0, output: 0, cached: 0, reasoning: 0 };
  const signals: string[] = [];
  const overrunReasons = new Set<string>();
  let estimatedTokens: number | null = null;

  const perExec: Parameters<typeof buildTimeline>[0]["perExec"] = [];
  for (const e of execs) {
    const [evidence, sessions, usageRows, slice, overruns] =
      await Promise.all([
        stores.evidence.listByExecution(e.id),
        stores.sessions.listByExecution(e.id),
        stores.usage.listByExecution(e.id),
        stores.sliceEstimates.latestByExecution(e.id),
        stores.overruns.listByExecution(e.id),
      ]);
    perExec.push({ exec: e, evidence, sessions });
    const totals = usageTotals(usageRows);
    tokenTotals.input += totals.inputTokens;
    tokenTotals.output += totals.outputTokens;
    tokenTotals.cached += totals.cachedInputTokens;
    tokenTotals.reasoning += totals.reasoningTokens;
    const budget = slice
      ? slice.estimatedInputTokens + slice.estimatedOutputTokens
      : null;
    if (budget !== null) {
      estimatedTokens = (estimatedTokens ?? 0) + budget;
      signals.push(deriveBudgetSignal(totals.usedTokens, budget));
    }
    for (const o of overruns) overrunReasons.add(o.reason);
  }

  const timeline = await buildTimeline(
    {
      assignments,
      snapshots,
      verdicts,
      obligations,
      budgetEvents,
      perExec,
    },
    { ...deps, stores },
  );

  const latestSnapshot = snapshots.at(-1);
  return {
    taskId: task.id,
    projectId: task.projectId,
    title: task.title,
    status: task.status,
    goal: spec?.instructions?.goal ?? null,
    createdAtMs: task.createdAtMs,
    executions,
    verification: verificationOf(verdicts, latestSnapshot),
    settlement: {
      state: settlementStateOf(obligations),
      obligations: obligations.map((o) => ({
        role: o.role,
        amount: o.amount,
        currency: o.currency,
        condition: o.condition,
        status: o.status,
        jobRef: o.jobRef,
        correlationId: o.correlationId,
        escrowState: o.escrowState,
        depositTxHash: o.depositTxHash,
        releaseTxHash: o.releaseTxHash,
        reclaimTxHash: o.reclaimTxHash,
        settledAtMs: o.settledAtMs,
      })),
    },
    economics: {
      estimate: econ.payment.estimated
        ? {
            version: econ.payment.estimated.version,
            total: econ.payment.estimated.total,
            currency: "USDC",
            roleBudgets: econ.payment.estimated.roleBudgets as {
              coder: string;
              reviewer: string;
            },
            includedReworkIterations:
              econ.payment.estimated.includedReworkIterations,
          }
        : null,
      escrowed: econ.payment.escrowed,
      settled: econ.payment.settled,
      refunded: econ.payment.refunded,
      actualPaid: econ.payment.actualPaid,
      delta: econ.payment.delta,
      deltaPct: econ.payment.deltaPct,
      tokens: {
        input: tokenTotals.input,
        output: tokenTotals.output,
        cachedInput: tokenTotals.cached,
        reasoning: tokenTotals.reasoning,
        used: tokenTotals.input + tokenTotals.output,
        estimated: estimatedTokens,
      },
      budgetSignal: worstSignal(signals),
      overrunReasons: [...overrunReasons],
    },
    timeline,
  };
}
