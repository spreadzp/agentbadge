/**
 * SLICE-282-4 (EPIC-282): refund enrichment core — recon evidence →
 * sendable pending rows (pull-flow step 10). Timer/wiring lives in
 * services/refund-enrichment-worker.ts.
 *
 * A `needs_enrichment` refund_record is a DEBT marker written by the
 * pull endpoint's recon branch (authorizationState=USED, payment
 * context unknown at write time). Enrichment fills
 * paymentTx/amountAtomic/asset from chain evidence and flips to
 * `pending` — the manual-ops queue. NEVER sends money (C12: recon
 * evidence ≠ refund execution).
 *
 * Evidence per rail:
 * - self-settle: row.nonce IS the client-broadcast txHash — probe
 *   getTransaction(nonce) directly, no getLogs round-trip.
 * - eip-3009: AuthorizationUsed(authorizer, nonce) getLogs @USDC →
 *   txHash → decode transferWithAuthorization input.
 * Checks (arc-audit C2): tx.to == usdc, decoded authorizer == payer,
 * decoded payee == payTo (a transfer to anyone else proves nothing for
 * THIS seller), receipt status == success (reverted/pending ≠ paid),
 * (logs path) decoded nonce == row.nonce. Missing/contradictory →
 * reconciliation_anomaly, row STAYS needs_enrichment — the amount is
 * never invented (C13).
 *
 * Promotion-time re-check (arc-audit C3 + D-282-CN-5): voiding a debt
 * requires POSITIVE delivery evidence — a mere UsageRecord is post-settle
 * accounting written BEFORE the handler ran, never proof of delivery.
 * Matrix: no UR → enrich; UR + fulfillment VALID → void (delivered);
 * UR + INVALID → enrich (delivery failed, debt real); UR + missing/
 * unknown → keep needs_enrichment as manual-reconciliation anomaly.
 * Transport/RPC failures are typed UNAVAILABLE — retried next tick,
 * never logged as contradictory evidence.
 *
 * Idempotent (R2-2): rows re-listed each tick; the needs_enrichment→
 * pending|failed|voided transitions are guarded CAS — concurrent/crash
 * retries are no-ops by construction.
 */

import type {
  RefundRecordRow,
  RefundRecordStore,
  UsageRecordRow,
  UsageRecordStore,
} from "@agentbadge/database";
import { logger } from "@agentbadge/passport/logger";

import { decodeTwa } from "./refund-enrichment-abi.js";

export { AUTH_USED_EVENT } from "./refund-enrichment-abi.js";

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const BATCH_LIMIT = 50;

/** Chain probes — injectable (production wraps a viem public client). */
export interface EnrichmentChainDeps {
  /** USDC contract — emitter + decode target. */
  usdcAddress: string;
  /** THIS seller's payTo — a transfer to anyone else is not our debt. */
  payTo: string;
  /** eth_getTransactionByHash — null when the hash isn't a tx. */
  getTransaction(
    hash: `0x${string}`,
  ): Promise<{ input: string; to: string | null } | null>;
  /** eth_getTransactionReceipt status ("success"|"reverted") — null unknown. */
  getReceiptStatus(hash: `0x${string}`): Promise<string | null>;
  /** AuthorizationUsed(authorizer, nonce) @usdc → matching txHashes. */
  getAuthUsedLogs(
    authorizer: string,
    nonce: string,
    fromBlock?: bigint,
  ): Promise<(string | null)[]>;
  /** C3: a delivered UsageRecord voids the refund debt. */
  usageRecords?: UsageRecordStore;
  /** D-282-CN-5: post-handler fulfillment outcome for a usage row.
   *  VALID delivery evidence is the ONLY thing that may void a debt. */
  fulfillmentOutcome?: (
    ur: UsageRecordRow,
  ) => Promise<"VALID" | "INVALID" | "INDETERMINATE" | "UNAVAILABLE">;
}

export interface EnrichmentResult {
  checked: number; enriched: number; anomalies: number; skipped: number;
  /** Rows voided because delivery evidence exists (C3). */
  voided: number;
  /** Transport/RPC/transient failures — retried next tick, never
   *  counted as contradictory evidence (D-282-CN-6). */
  unavailable: number;
}

const eq = (a: string | null | undefined, b: string) =>
  (a ?? "").toLowerCase() === b.toLowerCase();

function anomaly(
  reason: string,
  row: RefundRecordRow,
  extra: Record<string, unknown> = {},
): void {
  // C13: contradictory/missing evidence → ops anomaly; nothing invented.
  logger.error(`refund-enrichment: reconciliation_anomaly — ${reason}`, {
    id: row.id,
    network: row.network,
    payer: row.payer,
    nonce: row.nonce,
    ...extra,
  });
}

/** Resolve + verify a payment tx; anomaly reason already logged. */
async function verifyTx(
  row: RefundRecordRow,
  txHash: string,
  deps: EnrichmentChainDeps,
  checkNonce: boolean,
): Promise<
  | { paymentTx: string; amountAtomic: string; asset: string }
  | "anomaly"
  | "unavailable"
> {
  const tx = await deps.getTransaction(txHash as `0x${string}`);
  if (!tx) {
    anomaly("resolved tx not found", row, { txHash });
    return "anomaly";
  }
  const status = await deps.getReceiptStatus(txHash as `0x${string}`);
  // Null receipt = tx pending/unknown — transient state, retried next
  // tick; only a definitive non-success is contradictory evidence.
  if (status === null) return "unavailable";
  if (status !== "success") {
    anomaly("tx receipt is not a success", row, { txHash, status });
    return "anomaly";
  }
  if (!eq(tx.to, deps.usdcAddress)) {
    anomaly("tx target is not the USDC contract", row, { txHash, to: tx.to });
    return "anomaly";
  }
  const twa = decodeTwa(tx.input);
  if (!twa) {
    anomaly("tx input is not transferWithAuthorization", row, { txHash });
    return "anomaly";
  }
  if (!eq(twa.from, row.payer)) {
    anomaly("authorizer != payer", row, { txHash, authorizer: twa.from });
    return "anomaly";
  }
  // C2: a transfer whose payee is not THIS seller proves no debt.
  if (!eq(twa.to, deps.payTo)) {
    anomaly("payee != seller payTo", row, { txHash, payee: twa.to });
    return "anomaly";
  }
  if (checkNonce && !eq(twa.nonce, row.nonce ?? "")) {
    anomaly("decoded nonce != record nonce", row, {
      txHash,
      decodedNonce: twa.nonce,
    });
    return "anomaly";
  }
  return {
    paymentTx: txHash,
    amountAtomic: twa.value.toString(),
    asset: tx.to ?? deps.usdcAddress,
  };
}

export interface EnrichmentDeps extends EnrichmentChainDeps {
  /** Optional getLogs lower bound (bounded range on busy chains, M4). */
  fromBlock?: bigint;
}

async function enrichOne(
  row: RefundRecordRow,
  store: RefundRecordStore,
  deps: EnrichmentDeps,
): Promise<"enriched" | "anomaly" | "skipped" | "voided" | "unavailable"> {
  if (!row.nonce) return "skipped"; // unkeyed legacy row — nothing to look up
  if (!deps.payTo) {
    // Without the seller's receiving address nothing can be proven —
    // fail-closed rather than enrich a debt we can't verify (C2).
    anomaly("seller payTo not configured — cannot verify payee", row);
    return "anomaly";
  }

  // C3 + D-282-CN-5: a UsageRecord is post-settle accounting written
  // BEFORE the handler ran — never delivery proof by itself. Only
  // positive post-handler fulfillment evidence may void the debt.
  if (deps.usageRecords && row.network) {
    const ur = await deps.usageRecords
      .getByNonce(row.network, row.payer, row.nonce)
      .catch(() => null);
    if (ur) {
      const outcome = deps.fulfillmentOutcome
        ? await deps.fulfillmentOutcome(ur).catch(() => "UNAVAILABLE" as const)
        : ("INDETERMINATE" as const);
      if (outcome === "VALID") {
        const voided = await store.transition(
          row.id,
          "needs_enrichment",
          "voided" as never, // until @agentbadge/database >0.7.7 carries the state union
        );
        if (voided) {
          anomaly("fulfillment evidence exists — recon case closed as voided (not refund failure)", row, {
            usageRecordId: ur.id,
          });
        }
        return "voided";
      }
      if (outcome === "UNAVAILABLE") return "unavailable";
      // INDETERMINATE: possibly-delivered — neither void nor enrich
      // into a sendable state; manual reconciliation.
      if (outcome !== "INVALID") {
        anomaly("usage record without delivery evidence — manual reconciliation", row, {
          usageRecordId: ur.id,
        });
        return "anomaly";
      }
      // INVALID (e.g. upstream_error): delivery failed — the debt is
      // real; fall through and enrich payment facts normally.
    }
  }

  let txHash: string | null = null;
  let checkNonce = true;

  // Self-settle fast path: nonce IS the client-broadcast txHash.
  if (TX_HASH_RE.test(row.nonce)) {
    const tx = await deps
      .getTransaction(row.nonce as `0x${string}`)
      .catch(() => null);
    if (tx) {
      txHash = row.nonce;
      // The decoded auth-nonce differs from the txHash nonce on this
      // rail — the tx's success + authorizer + payee are the evidence.
      checkNonce = false;
    }
  }

  if (!txHash) {
    const hits = (
      await deps.getAuthUsedLogs(row.payer, row.nonce, deps.fromBlock)
    ).filter((h): h is string => Boolean(h));
    if (hits.length === 0) {
      anomaly("AuthorizationUsed event not found", row);
      return "anomaly";
    }
    if (hits.length > 1) {
      anomaly("multiple AuthorizationUsed events for one nonce", row, {
        txHashes: hits,
      });
      return "anomaly";
    }
    txHash = hits[0]!;
  }

  const patch = await verifyTx(row, txHash, deps, checkNonce);
  if (patch === "anomaly") return "anomaly";
  if (patch === "unavailable") return "unavailable";
  const flipped = await store.transition(
    row.id,
    "needs_enrichment",
    "pending",
    patch,
  );
  return flipped ? "enriched" : "skipped";
}

export async function enrichRefundRecords(
  store: RefundRecordStore,
  deps: EnrichmentDeps,
  limit = BATCH_LIMIT,
): Promise<EnrichmentResult> {
  const rows = await store.listByState("needs_enrichment", limit);
  const r: EnrichmentResult = {
    checked: rows.length,
    enriched: 0,
    anomalies: 0,
    skipped: 0,
    voided: 0,
    unavailable: 0,
  };
  for (const row of rows) {
    let outcome: Awaited<ReturnType<typeof enrichOne>>;
    try {
      outcome = await enrichOne(row, store, deps);
    } catch (err) {
      // Transport/RPC/probe throw — typed UNAVAILABLE (D-282-CN-6):
      // retried next tick, never mistaken for contradictory evidence.
      logger.warn("refund-enrichment: chain probe unavailable — row deferred", {
        id: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
      outcome = "unavailable";
    }
    if (outcome === "enriched") r.enriched += 1;
    else if (outcome === "anomaly") r.anomalies += 1;
    else if (outcome === "voided") r.voided += 1;
    else if (outcome === "unavailable") r.unavailable += 1;
    else r.skipped += 1;
  }
  return r;
}
