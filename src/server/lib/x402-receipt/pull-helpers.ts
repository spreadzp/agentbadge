/**
 * SLICE-282-3/6: helpers for the x402-receipt route — split out to keep
 * the route file under the 300-line cap. Query parsing, RL buckets,
 * the recon create-or-get credited() and the response shape.
 */
import type { Context } from "hono";
import type {
  RefundRecordRow,
  RefundRecordStore,
} from "@agentbadge/database";

import type { RateLimitStore } from "../../middleware/rate-limit.js";
import type { ReceiptPullQuery } from "./auth.js";

export const RECEIPT_VERSION = "x402receipt1";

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
    credit: { kind: "refund", status: args.status },
  };
}
