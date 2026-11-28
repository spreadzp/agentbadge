/**
 * EPIC-260 / SLICE-260-4 — chain-fact reads + reconciliation.
 *
 * `recordReceipt`/`refreshObligation` are the bridge between adapter
 * observations and the stored rows: the obligation's PUBLIC status is
 * always `deriveSettlementStatus` output (the r2 matrix), never a
 * freeform write. RPC-down surfaces as UNVERIFIED — "no data" is
 * never conflated with "negative result".
 */

import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoObligationRow,
  ProcessDemoReceiptRow,
} from "@agentbadge/database";

import {
  deriveSettlementStatus,
  type EscrowAdapter,
  type ReceiptState,
} from "./settlement-contracts";
import {
  conflict,
  notFound,
  nowOf,
  ProcessDemoError,
  rollupTask,
  type ProcessDemoDeps,
} from "./service";

export const requireEscrow = (deps: ProcessDemoDeps): EscrowAdapter => {
  if (!deps.escrow) {
    throw new ProcessDemoError(
      "no escrow adapter — configure deps.escrow",
      "ESCROW_UNCONFIGURED",
      503,
    );
  }
  return deps.escrow;
};

// ─── Receipts (chain tx facts — r2 verification surface) ──────────

/** Upsert the stored receipt row for a chain tx from the adapter's
 *  live read. `null` adapter → "unavailable" (never "failed"). */
export async function recordReceipt(
  deps: ProcessDemoDeps,
  obligationId: string,
  purpose: string,
  txHash: string,
): Promise<ProcessDemoReceiptRow | null> {
  const escrow = requireEscrow(deps);
  const view = await escrow.receipt(txHash);
  const existing = await deps.stores.receipts.getByTxHash(txHash);
  const status = view ? view.status : "unavailable";
  if (existing) {
    await deps.stores.receipts.applyStatus(
      existing.id,
      existing.receiptStatus,
      status,
      {
        blockNumber: view?.blockNumber,
        confirmations: view?.confirmations,
        checkedAtMs: nowOf(deps),
      },
    );
    return deps.stores.receipts.getByTxHash(txHash);
  }
  return deps.stores.receipts.create({
    id: randomUUID(),
    obligationId,
    txHash,
    chainId: escrow.chainId(),
    purpose,
    receiptStatus: status,
    blockNumber: view?.blockNumber ?? null,
    confirmations: view?.confirmations ?? null,
    checkedAtMs: nowOf(deps),
    source: "rpc",
    payload: {} as JsonValue,
  });
}

/** Latest known receipt state for the release tx (matrix input). */
async function releaseReceiptState(
  deps: ProcessDemoDeps,
  o: ProcessDemoObligationRow,
): Promise<ReceiptState> {
  if (!o.releaseTxHash) return "none";
  const row = await deps.stores.receipts.getByTxHash(o.releaseTxHash);
  return (row?.receiptStatus as ReceiptState | undefined) ?? "none";
}

/** Re-derive the obligation's public status from live chain facts. */
export async function refreshObligation(
  deps: ProcessDemoDeps,
  o: ProcessDemoObligationRow,
): Promise<ProcessDemoObligationRow> {
  const escrow = requireEscrow(deps);
  let escrowState = o.escrowState;
  try {
    escrowState = (await escrow.hold(o.jobRef)).state;
  } catch {
    // Hold read unreachable — the public status must say so.
    if (o.settleInitiated) {
      const patched = await deps.stores.obligations.applyPatch(
        o.id,
        o.status,
        { status: "UNVERIFIED" },
      );
      return patched ?? o;
    }
    return o;
  }
  const receipt = await releaseReceiptState(deps, o);
  const status = deriveSettlementStatus({
    settleInitiated: o.settleInitiated,
    releaseTxHash: o.releaseTxHash,
    escrowState,
    receipt,
  });
  const patch: Parameters<
    typeof deps.stores.obligations.applyPatch
  >[2] = { status, escrowState };
  if (status === "CONFIRMED" && o.settledAtMs === null) {
    patch.settledAtMs = nowOf(deps);
  }
  const next = await deps.stores.obligations.applyPatch(
    o.id,
    o.status,
    patch,
  );
  return next ?? o;
}

// ─── Reconcile / reclaim ──────────────────────────────────────────

/** Re-read chain facts for every obligation → derived statuses. */
export async function reconcileTask(
  taskId: string,
  deps: ProcessDemoDeps,
): Promise<{ taskId: string; obligations: ProcessDemoObligationRow[] }> {
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) throw notFound("task");
  requireEscrow(deps);
  const obs = await deps.stores.obligations.listByTask(taskId);
  const out: ProcessDemoObligationRow[] = [];
  for (const o of obs) {
    if (o.releaseTxHash) {
      await recordReceipt(deps, o.id, "release", o.releaseTxHash);
    }
    out.push(await refreshObligation(deps, o));
  }
  await rollupTask(taskId, deps);
  return { taskId, obligations: out };
}

/** Poster-side refund through the contract's own lifecycle (VULN-1:
 *  once completedAt is set the reclaim is permanently blocked — we
 *  surface the same rule before broadcasting). */
export async function reclaimObligation(
  taskId: string,
  role: string,
  deps: ProcessDemoDeps,
): Promise<ProcessDemoObligationRow> {
  const escrow = requireEscrow(deps);
  const o = await deps.stores.obligations.getByTaskRole(taskId, role);
  if (!o) throw notFound(`obligation ${taskId}/${role}`);
  const hold = await escrow.hold(o.jobRef);
  if (hold.state === "reclaimed" || o.status === "RECLAIMED") {
    const patched = await deps.stores.obligations.applyPatch(
      o.id,
      o.status,
      { status: "RECLAIMED", escrowState: "reclaimed" },
    );
    await rollupTask(taskId, deps);
    return patched ?? o;
  }
  if (hold.state !== "held") {
    throw conflict(
      `obligation ${o.id} escrow is ${hold.state} — only a held deposit reclaims`,
      "RECLAIM_STATE",
    );
  }
  if (hold.approved) {
    throw conflict(
      `obligation ${o.id} is poster-approved — reclaim is permanently blocked on-chain`,
      "RECLAIM_BLOCKED",
    );
  }
  const { txHash } = await escrow.reclaim({ jobRef: o.jobRef });
  await recordReceipt(deps, o.id, "reclaim", txHash);
  const cur = await deps.stores.obligations.getById(o.id);
  const patched = await deps.stores.obligations.applyPatch(
    o.id,
    cur!.status,
    {
      status: "RECLAIMED",
      escrowState: "reclaimed",
      reclaimTxHash: txHash,
    },
  );
  await rollupTask(taskId, deps);
  return patched ?? cur!;
}
