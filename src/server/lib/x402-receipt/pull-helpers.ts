/**
 * SLICE-282-3/6: helpers for the x402-receipt route — split out to keep
 * the route file under the 300-line cap. Query parsing, RL buckets,
 * the recon create-or-get credited() and the response shape.
 */
import type { Context } from "hono";
import type {
  EconLedgerStore,
  RefundRecordRow,
  RefundRecordStore,
  UsageRecordRow,
} from "@agentbadge/database";

import type { RateLimitStore } from "../../middleware/rate-limit.js";
import type { ReceiptPullQuery } from "./auth.js";

export const RECEIPT_VERSION = "x402receipt1";
export const RECEIPT_SCHEMA_VERSION = "1";
export const RECEIPT_CLAIM_TYPE = "agentbadge.x402-payment-evidence";

export type EvidenceOutcome =
  | "VALID"
  | "INVALID"
  | "NOT_MAPPABLE"
  | "INDETERMINATE"
  | "NOT_FOUND"
  | "UNAVAILABLE";

export type ReceiptClaimType =
  | "payment_verification"
  | "payment_execution"
  | "settlement"
  | "usage_accounting"
  | "fulfillment"
  | "refund_execution"
  | "reconciliation";

export interface ReceiptClaim {
  type: ReceiptClaimType;
  outcome: EvidenceOutcome;
  source: string;
  observedAt?: string;
  reference?: string;
  detail?: string;
}

export function claim(
  type: ReceiptClaimType,
  outcome: EvidenceOutcome,
  source: string,
  extra: Partial<Omit<ReceiptClaim, "type" | "outcome" | "source">> = {},
): ReceiptClaim {
  return { type, outcome, source, ...extra };
}

export function receiptBase(q: {
  network: string;
  payer: string;
  nonce: string;
}) {
  return {
    version: RECEIPT_VERSION,
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    claimType: RECEIPT_CLAIM_TYPE,
    paymentIdentity: {
      network: q.network,
      payer: q.payer,
      nonce: q.nonce,
    },
    network: q.network,
    payer: q.payer,
    nonce: q.nonce,
  };
}

export const fail = (c: Context, status: 400 | 401 | 429 | 503, error: string) =>
  c.json({ error }, status);

export async function rlHit(
  store: RateLimitStore,
  key: string,
  windowMs: number,
): Promise<number> {
  if (store.hit) {
    const e = await store.hit(key, windowMs).catch(() => undefined);
    if (e) return e.count;
  }
  const now = Date.now();
  const e = store.get(key);
  const next =
    !e || e.resetAt <= now
      ? { count: 1, resetAt: now + windowMs }
      : { count: e.count + 1, resetAt: e.resetAt };
  store.set(key, next);
  return next.count;
}

const NETWORK_RE = /^eip155:\d{1,18}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

export function parseQuery(c: Context): ReceiptPullQuery | null {
  const network = c.req.query("network")?.trim();
  const payer = c.req.query("payer")?.trim().toLowerCase();
  const nonce = c.req.query("nonce")?.trim().toLowerCase();
  const tx = c.req.query("tx")?.trim().toLowerCase();
  if (!network || !NETWORK_RE.test(network)) return null;
  if (!payer || !ADDR_RE.test(payer)) return null;
  if (!nonce || !BYTES32_RE.test(nonce)) return null;
  if (tx !== undefined && !BYTES32_RE.test(tx)) return null;
  return { network, payer, nonce, ...(tx ? { tx } : {}) };
}

/** Recon create-or-get → `credited` row (pinned flow steps 8-9).
 *  `initial` is the honest seed state; every fresh recon row starts
 *  needs_enrichment — the enrichment worker promotes it only on
 *  verified chain evidence (C13 — never sendable on creation).
 *  arc-audit M7: the client's `tx` hint is NEVER persisted or echoed —
 *  it is a hint inside the signed message, not evidence (C15). */
export async function credited(
  refundRecords: RefundRecordStore,
  q: ReceiptPullQuery,
  reason: string,
  initial?: {
    state?: "pending" | "needs_enrichment";
    amountAtomic?: string | null;
    asset?: string | null;
    paymentTx?: string | null;
  },
): Promise<{ row: RefundRecordRow; status: string }> {
  const { row } = await refundRecords.createOrGet({
    network: q.network,
    payer: q.payer,
    nonce: q.nonce,
    paymentTx: initial?.paymentTx ?? null,
    amountAtomic: initial?.amountAtomic ?? null,
    asset: initial?.asset ?? null,
    reason,
    source: "receipt_pull",
    state: initial?.state ?? "needs_enrichment",
  });
  return { row, status: row.state };
}

/** The credited-verdict body — only server-verified paymentTx is
 *  echoed (M7), never the client-supplied tx hint. */
export function creditBody(args: {
  base: Record<string, unknown>;
  row: RefundRecordRow;
  status: string;
  asset?: string;
  claims?: ReceiptClaim[];
  extra?: Record<string, unknown>;
}) {
  const extra = args.extra ?? {};
  return {
    ...args.base,
    verdict: "credited" as const,
    ...(args.row.paymentTx ? { tx: args.row.paymentTx } : {}),
    resource: extra.resource,
    amount: args.row.amountAtomic ?? extra.amount,
    asset: args.row.asset ?? args.asset,
    claims: args.claims ?? [],
    credit: { kind: "refund", status: args.status },
  };
}

export function refundClaims(row: RefundRecordRow): ReceiptClaim[] {
  const out: ReceiptClaim[] = [
    claim("reconciliation", "VALID", "refund_records", {
      reference: row.id,
      detail: `reconciliation case ${row.state}; reason=${row.reason}`,
    }),
  ];
  out.push(
    claim(
      "refund_execution",
      (row.state as string) === "sent"
        ? "VALID"
        : (row.state as string) === "failed"
          ? "INVALID"
          : (row.state as string) === "voided"
            ? "NOT_MAPPABLE"
            : "INDETERMINATE",
      "refund_records",
      {
        reference: row.id,
        detail:
          (row.state as string) === "needs_enrichment"
            ? "recon enrichment incomplete — not sendable, not proven debt"
            : (row.state as string) === "voided"
              ? "recon case closed: delivery evidence voided the refund debt"
              : `refund execution state ${row.state}`,
      },
    ),
  );
  return out;
}

export interface FulfillmentEvidence {
  claim: ReceiptClaim;
  outcome: "VALID" | "INVALID" | "INDETERMINATE" | "UNAVAILABLE";
}

/** Read the post-handler fulfillment projection for one UsageRecord.
 *  Absence is INDETERMINATE, never negative proof: emits are intentionally
 *  fire-and-forget and old rows predate the projection. */
export async function fulfillmentEvidence(
  ledger: EconLedgerStore | undefined,
  ur: UsageRecordRow,
): Promise<FulfillmentEvidence> {
  if (!ledger) {
    return {
      outcome: "UNAVAILABLE",
      claim: claim("fulfillment", "UNAVAILABLE", "econ_ledger", {
        reference: ur.id,
        detail: "fulfillment ledger is not configured",
      }),
    };
  }
  let rows;
  try {
    rows = await ledger.listBySourceId("x402", `${ur.id}~fulfill`, { limit: 1 });
  } catch {
    return {
      outcome: "UNAVAILABLE",
      claim: claim("fulfillment", "UNAVAILABLE", "econ_ledger", {
        reference: ur.id,
        detail: "fulfillment ledger read failed",
      }),
    };
  }
  const event = rows[0]?.event;
  if (!event) {
    return {
      outcome: "INDETERMINATE",
      claim: claim("fulfillment", "INDETERMINATE", "x402_fulfillment", {
        reference: ur.id,
        detail: "no post-handler fulfillment observation recorded",
      }),
    };
  }
  const payload = event.payload as {
    outcome?: string;
    observedAt?: string;
    httpStatus?: number;
  };
  const observedAt = payload.observedAt ?? event.at;
  const base = {
    reference: ur.id,
    observedAt,
    detail: `handler outcome ${payload.outcome ?? "unknown"}${
      payload.httpStatus ? ` HTTP ${payload.httpStatus}` : ""
    }`,
  };
  if (payload.outcome === "handler_completed") {
    return {
      outcome: "VALID",
      claim: claim("fulfillment", "VALID", "x402_fulfillment", base),
    };
  }
  if (payload.outcome === "upstream_error") {
    return {
      outcome: "INVALID",
      claim: claim("fulfillment", "INVALID", "x402_fulfillment", base),
    };
  }
  return {
    outcome: "INDETERMINATE",
    claim: claim("fulfillment", "INDETERMINATE", "x402_fulfillment", base),
  };
}

/** Seller-local payment facts carried by a UsageRecord. The row is
 *  post-settle accounting evidence only — fulfillment is separate. */
export function usagePaymentClaims(ur: UsageRecordRow): ReceiptClaim[] {
  const observedAt = new Date(ur.createdAtMs).toISOString();
  return [
    claim("payment_execution", "VALID", "usage_record", {
      reference: ur.id,
      observedAt,
      detail: "seller-local record written after settle success",
    }),
    claim("settlement", "VALID", "usage_record", {
      reference: ur.id,
      observedAt,
      detail: "post-settle accounting observation, not a chain timestamp",
    }),
    claim("usage_accounting", "VALID", "usage_record", {
      reference: ur.id,
      observedAt,
    }),
  ];
}
