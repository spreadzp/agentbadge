/**
 * EPIC-260 / SLICE-260-4 — settlement service (settle).
 *
 * settleTask iterates the task's obligations and releases each whose
 * condition is met NOW — evaluated from execution state, never from
 * a claim: coder FINAL_ACCEPTANCE and reviewer REVIEW_COMPLETED both
 * resolve to the bound execution's ACCEPTED terminal. Unmet
 * conditions report CONDITION_NOT_MET and write nothing on-chain.
 *
 * Idempotency: settle is replay-safe — CONFIRMED/RECLAIMED are
 * terminal short-circuits, a recorded releaseTxHash resumes at
 * receipt-verification, and the `pay` ledger emit uses a
 * deterministic seq the ledger dedupes (G14/G30). Reclaim lives in
 * settlement-chain.ts with the reconcile reads.
 */
import type { ProcessDemoObligationRow } from "@agentbadge/database";

import { PAY_SETTLE_SEQ } from "./settlement-contracts";
import {
  recordReceipt,
  refreshObligation,
  requireEscrow,
} from "./settlement-chain";
import {
  conflict,
  emitOf,
  notFound,
  nowOf,
  ProcessDemoError,
  rollupTask,
  type ProcessDemoDeps,
} from "./service";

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
  // S8/C2 belt: release pays the on-chain claimer — a hold squatting
  // on our jobRef with a different claimer must never see approve.
  if (
    hold.claimer !== undefined &&
    hold.claimer.toLowerCase() !== cur.recipientWallet.toLowerCase()
  ) {
    return {
      role: o.role,
      status: cur.status,
      skipped: `FOREIGN_CLAIMER:${hold.claimer}`,
    };
  }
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
