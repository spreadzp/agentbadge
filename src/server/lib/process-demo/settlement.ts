/**
 * EPIC-260 / SLICE-260-4 — settlement service (fund + settle).
 *
 * The TaskEscrow lifecycle is the ONLY money path (D-260-12):
 *
 *   fundTask   — one obligation per payable participant ((taskId,role)
 *               unique; jobRef deterministic → a retried deposit hits
 *               the SAME chain slot); deposit locks funds under the
 *               bound wallet snapshot (D-260-11 — never re-derived).
 *   settleTask — per-obligation release, gated on the obligation's
 *               condition evaluated NOW from execution state:
 *                 coder    FINAL_ACCEPTANCE → exec ACCEPTED
 *                 reviewer REVIEW_COMPLETED → exec ACCEPTED
 *               approveRelease → release → receipt → status matrix.
 *
 * Idempotency: settle is replay-safe — CONFIRMED/RECLAIMED are
 * terminal short-circuits, a recorded releaseTxHash resumes at
 * receipt-verification, and the `pay` ledger emit uses a
 * deterministic seq the ledger dedupes (G14/G30). Reclaim lives in
 * settlement-chain.ts with the reconcile reads.
 */
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type { ProcessDemoObligationRow } from "@agentbadge/database";

import {
  obligationJobRef,
  PAY_SETTLE_SEQ,
  taskCorrelationId,
  usdcToAtomic,
  type FundTaskInput,
} from "./settlement-contracts";
import {
  recordReceipt,
  refreshObligation,
  requireEscrow,
  resolveFundingPlan,
} from "./settlement-chain";
import {
  badInput,
  conflict,
  emitOf,
  notFound,
  nowOf,
  ProcessDemoError,
  rollupTask,
  type ProcessDemoDeps,
} from "./service";

// ─── Fund ─────────────────────────────────────────────────────────

export interface FundResult {
  taskId: string;
  obligations: ProcessDemoObligationRow[];
}

export async function fundTask(
  taskId: string,
  input: FundTaskInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<FundResult> {
  const escrow = requireEscrow(deps);
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) throw notFound("task");
  const execs = await deps.stores.executions.listByTask(taskId);

  // Default the funding plan from the operative TaskEstimate
  // (D-260-15) — explicit obligations override it.
  const reqs = await resolveFundingPlan(taskId, input.obligations, deps);

  for (const req of reqs) {
    const exec = execs.find((e) => e.role === req.role);
    if (!exec) {
      throw badInput(
        `no ${req.role} execution on task ${taskId} — funding targets bound executions`,
      );
    }
    if (!exec.assignedWallet) {
      throw conflict(
        `execution ${exec.id} has no bound wallet — rebind first`,
        "OBLIGATION_NO_WALLET",
      );
    }
    const jobRef = obligationJobRef(taskId, req.role);
    let o = await deps.stores.obligations.getByTaskRole(taskId, req.role);
    if (!o) {
      o = await deps.stores.obligations.create({
        id: randomUUID(),
        taskId,
        correlationId: taskCorrelationId(taskId),
        executionId: exec.id,
        role: req.role,
        recipientWallet: exec.assignedWallet,
        amount: req.amount,
        currency: input.currency,
        condition:
          req.role === "coder" ? "FINAL_ACCEPTANCE" : "REVIEW_COMPLETED",
        status: "NOT_SETTLED",
        jobRef,
        payload: { fundedBy: operator } as JsonValue,
      });
      // A raced create returns null — adopt the winner's row.
      o ??= await deps.stores.obligations.getByTaskRole(taskId, req.role);
    } else if (o.amount !== req.amount || o.currency !== input.currency) {
      // Fund replay with DIFFERENT terms is an input error — the hold
      // slot is immutable once deposited.
      throw conflict(
        `obligation (${taskId},${req.role}) exists with ${o.amount} ${o.currency} — deposit slots are immutable`,
        "OBLIGATION_TERMS",
      );
    }
    if (!o) throw conflict(`obligation (${taskId},${req.role}) raced`);

    const hold = await escrow.hold(jobRef);
    if (hold.state === "none") {
      const { txHash } = await escrow.deposit({
        jobRef,
        claimer: o.recipientWallet,
        amountAtomic: usdcToAtomic(o.amount).toString(),
      });
      await recordReceipt(deps, o.id, "deposit", txHash);
      const cur = await deps.stores.obligations.getById(o.id);
      await deps.stores.obligations.applyPatch(o.id, cur!.status, {
        depositTxHash: txHash,
        escrowState: "held",
      });
    } else {
      // Resume path — the deposit landed before our row caught up;
      // the on-chain hold IS the fact (tx hash unknown, honestly).
      const cur = await deps.stores.obligations.getById(o.id);
      await deps.stores.obligations.applyPatch(o.id, cur!.status, {
        escrowState: hold.state,
      });
    }
  }
  await rollupTask(taskId, deps);
  return {
    taskId,
    obligations: await deps.stores.obligations.listByTask(taskId),
  };
}

// ─── Settle ───────────────────────────────────────────────────────

export interface ObligationSettleResult {
  role: string;
  status: string;
  skipped?: string;
  error?: string;
  releaseTxHash?: string | null;
}

async function settleOne(
  o: ProcessDemoObligationRow,
  deps: ProcessDemoDeps,
): Promise<ObligationSettleResult> {
  const escrow = requireEscrow(deps);
  if (o.status === "CONFIRMED" || o.status === "RECLAIMED") {
    return { role: o.role, status: o.status, skipped: "TERMINAL" };
  }
  // Condition gate — evaluated NOW from execution state, never from a
  // claim. FINAL_ACCEPTANCE (coder) and REVIEW_COMPLETED (reviewer)
  // both resolve to the bound execution's ACCEPTED terminal.
  const exec = await deps.stores.executions.getById(o.executionId);
  if (exec?.state !== "ACCEPTED") {
    return {
      role: o.role,
      status: o.status,
      skipped: `CONDITION_NOT_MET:${exec?.state ?? "NO_EXEC"}`,
    };
  }

  let cur = await refreshObligation(deps, o);
  if (cur.status === "CONFIRMED" || cur.status === "RECLAIMED") {
    return { role: o.role, status: cur.status, skipped: "TERMINAL" };
  }
  if (cur.escrowState !== "held") {
    throw conflict(
      `obligation ${o.id} escrow is ${cur.escrowState} — fund first`,
      "ESCROW_NOT_FUNDED",
    );
  }
  if (!cur.conditionMetAtMs) {
    cur =
      (await deps.stores.obligations.applyPatch(cur.id, cur.status, {
        conditionMetAtMs: nowOf(deps),
      })) ?? cur;
  }
  if (!cur.settleInitiated) {
    cur =
      (await deps.stores.obligations.applyPatch(cur.id, cur.status, {
        settleInitiated: true,
        status: "PENDING",
      })) ?? cur;
  }
  const hold = await escrow.hold(cur.jobRef);
  if (!hold.approved) {
    const { txHash } = await escrow.approveRelease({
      jobRef: cur.jobRef,
    });
    await recordReceipt(deps, cur.id, "approve", txHash);
  }
  if (!cur.releaseTxHash) {
    const { txHash } = await escrow.release({ jobRef: cur.jobRef });
    const fresh = await deps.stores.obligations.getById(cur.id);
    await deps.stores.obligations.applyPatch(cur.id, fresh!.status, {
      releaseTxHash: txHash,
      status: "PENDING_ON_CHAIN",
    });
    await recordReceipt(deps, cur.id, "release", txHash);
  } else {
    // Resume: the tx is recorded — re-verify its receipt.
    await recordReceipt(deps, cur.id, "release", cur.releaseTxHash);
  }
  const settled = await refreshObligation(
    deps,
    (await deps.stores.obligations.getById(o.id))!,
  );
  if (settled.status === "CONFIRMED") {
    // Canonical `pay` event — payload is the strict PayPayloadSchema
    // (rail/txHash/chainId/jobId/asset); extra audit fields don't fit
    // the kind's contract, so the obligation row stays the detail
    // surface and the event stays spec-clean.
    const chainNum = Number(escrow.chainId());
    emitOf(
      deps,
      exec,
      PAY_SETTLE_SEQ,
      "pay",
      {
        rail: "escrow",
        txHash: settled.releaseTxHash,
        ...(Number.isFinite(chainNum) && chainNum > 0
          ? { chainId: chainNum }
          : {}),
        jobId: o.jobRef,
        asset: o.currency,
      },
      "operator",
      o.amount,
    );
  }
  return {
    role: o.role,
    status: settled.status,
    releaseTxHash: settled.releaseTxHash,
  };
}

export interface SettleResult {
  taskId: string;
  results: ObligationSettleResult[];
}

/** Operator-commanded settle — iterates the task's obligations;
 *  unmet conditions report honestly, never write chain state. */
export async function settleTask(
  taskId: string,
  deps: ProcessDemoDeps,
  _operator: string,
): Promise<SettleResult> {
  requireEscrow(deps);
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) throw notFound("task");
  const obs = await deps.stores.obligations.listByTask(taskId);
  if (obs.length === 0) {
    throw conflict(
      `task ${taskId} has no escrow obligations — fund first`,
      "OBLIGATIONS_MISSING",
    );
  }
  const results: ObligationSettleResult[] = [];
  for (const o of obs) {
    // Per-obligation containment — one failing leg never aborts the
    // batch; its result row carries the typed error honestly.
    try {
      results.push(await settleOne(o, deps));
    } catch (err) {
      results.push({
        role: o.role,
        status: o.status,
        error:
          err instanceof ProcessDemoError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : String(err),
      });
    }
  }
  await rollupTask(taskId, deps);
  return { taskId, results };
}
