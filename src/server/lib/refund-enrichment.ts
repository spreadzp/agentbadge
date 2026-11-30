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
 * Checks: tx.to == usdc, decoded from == payer, (logs path) decoded
 * nonce == row.nonce. Missing/contradictory → reconciliation_anomaly,
 * row STAYS needs_enrichment — the amount is never invented (C13).
 *
 * Idempotent (R2-2): rows re-listed each tick; the needs_enrichment→
 * pending transition is a guarded CAS — concurrent/crash retries are
 * no-ops by construction.
 */

import { decodeFunctionData, parseAbiItem } from "viem";
import type {
  RefundRecordRow,
  RefundRecordStore,
} from "@agentbadge/database";
import { logger } from "@agentbadge/passport/logger";

export const AUTH_USED_EVENT = parseAbiItem(
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
);

const TWA_ABI = [
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const BATCH_LIMIT = 50;

/** Chain probes — injectable (production wraps a viem public client). */
export interface EnrichmentChainDeps {
  /** USDC contract — emitter + decode target. */
  usdcAddress: string;
  /** eth_getTransactionByHash — null when the hash isn't a tx. */
  getTransaction(
    hash: `0x${string}`,
  ): Promise<{ input: string; to: string | null } | null>;
  /** AuthorizationUsed(authorizer, nonce) @usdc → matching txHashes. */
  getAuthUsedLogs(
    authorizer: string,
    nonce: string,
  ): Promise<(string | null)[]>;
}

export interface EnrichmentResult {
  checked: number;
  enriched: number;
  anomalies: number;
  skipped: number;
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

function decodeTwa(
  input: string,
): { from: string; to: string; value: bigint; nonce: string } | null {
  try {
    const d = decodeFunctionData({ abi: TWA_ABI, data: input as `0x${string}` });
    const [from, to, value, , , nonce] = d.args as unknown as [
      string, string, bigint, bigint, bigint, string, number, string, string,
    ];
    return { from, to, value, nonce };
  } catch {
    return null;
  }
}

/** Resolve + verify a payment tx; anomaly reason already logged. */
async function verifyTx(
  row: RefundRecordRow,
  txHash: string,
  deps: EnrichmentChainDeps,
  checkNonce: boolean,
): Promise<
  { paymentTx: string; amountAtomic: string; asset: string } | "anomaly"
> {
  const tx = await deps.getTransaction(txHash as `0x${string}`);
  if (!tx) {
    anomaly("resolved tx not found", row, { txHash });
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

async function enrichOne(
  row: RefundRecordRow,
  store: RefundRecordStore,
  deps: EnrichmentChainDeps,
): Promise<"enriched" | "anomaly" | "skipped"> {
  if (!row.nonce) return "skipped"; // unkeyed legacy row — nothing to look up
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
      // rail — the tx's existence + authorizer are the evidence.
      checkNonce = false;
    }
  }

  if (!txHash) {
    const hits = (
      await deps.getAuthUsedLogs(row.payer, row.nonce)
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
  deps: EnrichmentChainDeps,
  limit = BATCH_LIMIT,
): Promise<EnrichmentResult> {
  const rows = await store.listByState("needs_enrichment", limit);
  const r: EnrichmentResult = {
    checked: rows.length,
    enriched: 0,
    anomalies: 0,
    skipped: 0,
  };
  for (const row of rows) {
    const outcome = await enrichOne(row, store, deps);
    if (outcome === "enriched") r.enriched += 1;
    else if (outcome === "anomaly") r.anomalies += 1;
    else r.skipped += 1;
  }
  return r;
}
