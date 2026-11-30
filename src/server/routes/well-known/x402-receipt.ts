/** SLICE-282-3: `GET /.well-known/x402-receipt` (draft x402receipt1,
 *  pin a4738e7f). Gate order is load-bearing (C14): source-RL → auth →
 *  payer-RL → sigHash replay insert → record lookups → chain probe.
 *  Errors are uniform `{error}` — never reveal payment existence.
 *  Verdicts (§7): delivered (UsageRecord) / pending (verified window
 *  open, Retry-After) / credited (recon refund row) / not_found
 *  (nothing anywhere + chain UNUSED). Chain-USED without a row creates
 *  the recon record once (keyed createOrGet, C11). */
import { Hono } from "hono";
import type { Context } from "hono";
import { encodePaymentResponseHeader } from "@x402/core/http";
import type {
  ReceiptPullStores,
  RefundRecordRow,
  UsageRecordStore,
} from "@agentbadge/database";

import { resolveClientIp } from "../../middleware/rate-limit.js";
import type { RateLimitStore } from "../../middleware/rate-limit.js";
import { lookupByPaymentIdentity } from "../../lib/refund-log.js";
import type { RefundLog } from "../../lib/refund-log.js";
import {
  parseAuthHeader,
  verifyReceiptPullAuth,
  type ReceiptPullQuery,
  type AuthOutcome,
} from "../../lib/x402-receipt/auth.js";
import type { ReceiptPullChain } from "../../lib/x402-receipt/chain.js";
import type { ReceiptAuthChain } from "../../lib/x402-receipt/auth.js";

const RETRY_AFTER_SEC = "15";
const RECEIPT_VERSION = "x402receipt1";

export interface X402ReceiptDeps {
  stores: ReceiptPullStores;
  usageRecords: UsageRecordStore;
  /** Coexist lookup over the legacy JSON refund log (282-4). */
  legacyRefunds?: RefundLog;
  /** Chain probe — only consulted for `chainCaip2` (v1: one network). */
  chain?: ReceiptPullChain;
  /** Contract-wallet auth probes (ERC-1271); absent → EOA-only. */
  authChain?: ReceiptAuthChain;
  chainCaip2?: string;
  /** Asset string for delivered rows (USDC address on the network). */
  asset?: string;
  rl?: { source: RateLimitStore; payer: RateLimitStore; rpc: RateLimitStore };
  rlMax?: { source?: number; payer?: number; rpc?: number };
  rlWindowMs?: number;
  nowSec?: () => number;
}

const fail = (c: Context, status: 400 | 401 | 429 | 503, error: string) =>
  c.json({ error }, status);

async function rlHit(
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

const NETWORK_RE = /^eip155:\d+$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

function parseQuery(c: Context): ReceiptPullQuery | null {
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

/** Recon create-or-get → `credited` body (pinned flow steps 8-9).
 *  `initial` is the honest seed state: a committed row carries known
 *  evidence → pending; a bare chain-USED has nothing verified →
 *  needs_enrichment (C13 — never sendable). */
async function credited(
  deps: X402ReceiptDeps,
  q: ReceiptPullQuery,
  reason: string,
  initial?: {
    state?: "pending" | "needs_enrichment";
    amountAtomic?: string | null;
    asset?: string | null;
    paymentTx?: string | null;
  },
): Promise<{ row: RefundRecordRow; status: string }> {
  const { row } = await deps.stores.refundRecords.createOrGet({
    network: q.network,
    payer: q.payer,
    nonce: q.nonce,
    paymentTx: initial?.paymentTx ?? q.tx ?? null,
    amountAtomic: initial?.amountAtomic ?? null,
    asset: initial?.asset ?? null,
    reason,
    source: "receipt_pull",
    ...(initial?.state ? { state: initial.state } : {}),
  });
  return { row, status: row.state };
}

export function createX402ReceiptRoutes(
  depsOrGet: X402ReceiptDeps | (() => X402ReceiptDeps),
) {
  const app = new Hono();
  const live = () =>
    typeof depsOrGet === "function" ? depsOrGet() : depsOrGet;

  app.get("/.well-known/x402-receipt", async (c) => {
    const deps = live();
    c.header("Cache-Control", "no-store"); // payer-authed mutable state
    const rlWindowMs = deps.rlWindowMs ?? 60_000;
    const rlMax = {
      source: deps.rlMax?.source ?? 60,
      payer: deps.rlMax?.payer ?? 30,
      rpc: deps.rlMax?.rpc ?? 10,
    };
    const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
    // 1-2: uniform 400, then source RL by client IP.
    const query = parseQuery(c);
    if (!query) return fail(c, 400, "invalid_request");
    if (deps.rl) {
      const n = await rlHit(deps.rl.source, `src:${resolveClientIp(c)}`, rlWindowMs);
      if (n > rlMax.source) return fail(c, 429, "rate_limited");
    }

    // 3: auth — every failure collapses onto one 401 (payment
    // existence is never a signal the client can read).
    const auth = parseAuthHeader(c.req.header("X402-Receipt-Auth"));
    if (!auth) return fail(c, 401, "unauthorized");
    const origin = new URL(c.req.url).origin;
    const verdict: AuthOutcome = await verifyReceiptPullAuth({
      query,
      auth,
      origin,
      nowSec: nowSec(),
      ...(deps.authChain ? { chain: deps.authChain } : {}),
    });
    if (!verdict.ok) return fail(c, 401, "unauthorized");

    // 4-5: payer RL, then atomic replay-cache insert (conflict → 401).
    if (deps.rl) {
      const n = await rlHit(deps.rl.payer, `payer:${query.payer}`, rlWindowMs);
      if (n > rlMax.payer) return fail(c, 429, "rate_limited");
    }
    const sigOk = await deps.stores.pullSigs.insert(
      verdict.sigHash,
      auth.expiresAt * 1000,
    );
    if (!sigOk) return fail(c, 401, "unauthorized");

    const base = {
      version: RECEIPT_VERSION,
      network: query.network,
      payer: query.payer,
      nonce: query.nonce,
    };
    const creditBody = (
      row: RefundRecordRow,
      status: string,
      extra: Record<string, unknown> = {},
    ) => ({
      ...base,
      verdict: "credited" as const,
      ...(row.paymentTx ?? query.tx
        ? { tx: row.paymentTx ?? query.tx }
        : {}),
      resource: extra.resource,
      amount: row.amountAtomic ?? extra.amount,
      asset: row.asset ?? deps.asset,
      credit: { kind: "refund", status },
    });

    // 6: UsageRecord → delivered (tx hint never decides — C15).
    const ur = await deps.usageRecords.getByNonce(
      query.network,
      query.payer,
      query.nonce,
    );
    if (ur) {
      return c.json({
        ...base,
        verdict: "delivered",
        tx: ur.txHash ?? undefined,
        resource: ur.resource,
        amount: ur.amount,
        asset: deps.asset ?? ur.currency,
        settledAt: new Date(ur.createdAtMs).toISOString(),
        paymentResponse: encodePaymentResponseHeader({
          success: true,
          payer: query.payer,
          transaction: ur.txHash ?? "",
          network: query.network as never,
          amount: ur.amount,
        }),
        credit: null,
      });
    }

    // 7: verified_payments window states.
    const vp = await deps.stores.verifiedPayments.getByKey(
      query.network,
      query.payer,
      query.nonce,
    );
    if (vp && vp.state === "pending" && vp.expiresAtMs > Date.now()) {
      c.header("Retry-After", RETRY_AFTER_SEC);
      return c.json({
        ...base,
        verdict: "pending",
        resource: vp.resource,
        amount: vp.amountAtomic,
        asset: vp.asset ?? deps.asset,
        credit: null,
      });
    }
    if (vp && vp.state === "committed") {
      // committed without a usage row = the anomaly C8 counts.
      console.warn(
        "verified_committed_without_usage_record",
        JSON.stringify({ network: query.network, payer: query.payer, nonce: query.nonce }),
      );
      const { row, status } = await credited(deps, query, "verified_committed", {
        state: "pending",
        amountAtomic: vp.amountAtomic,
        asset: vp.asset,
        paymentTx: vp.paymentTx,
      });
      return c.json(creditBody(row, status, { resource: vp.resource, amount: vp.amountAtomic }));
    }
    if (vp && vp.state === "refused") {
      // Refuse recorded the keyed refund row (282-4); legacy JSON
      // stays a coexist fallback.
      const hit = await lookupByPaymentIdentity({
        store: deps.stores.refundRecords,
        legacy: deps.legacyRefunds,
        network: query.network,
        payer: query.payer,
        nonce: query.nonce,
      });
      if (hit?.kind === "recon") {
        return c.json(
          creditBody(hit.row, hit.row.state, { resource: vp.resource }),
        );
      }
      if (hit?.kind === "legacy") {
        const r = hit.record;
        return c.json({
          ...base,
          verdict: "credited",
          ...(r.paymentTx ? { tx: r.paymentTx } : {}),
          resource: vp.resource,
          amount: r.amountAtomic,
          asset: r.asset ?? deps.asset,
          credit: { kind: "refund", status: r.status },
        });
      }
      // Refused but no refund row — fall to chain for ground truth.
    }
    // 8-9: chain probe on the configured network only — other
    // networks can only mean "not ours" → not_found.
    if (deps.chain && query.network === deps.chainCaip2) {
      if (deps.rl) {
        const n = await rlHit(deps.rl.rpc, `rpc:${query.payer}`, rlWindowMs);
        if (n > rlMax.rpc) return fail(c, 429, "rate_limited");
      }
      const state = await deps.chain.authorizationState(
        query.payer as `0x${string}`,
        query.nonce as `0x${string}`,
      );
      if (state === "unavailable") return fail(c, 503, "service_unavailable");
      if (state === "used") {
        const { row, status } = await credited(deps, query, "chain_used");
        return c.json(creditBody(row, status, { resource: vp?.resource }));
      }
    }
    return c.json({ ...base, verdict: "not_found", credit: null });
  });
  return app;
}
