/** SLICE-282-3/6: `GET /.well-known/x402-receipt` (draft x402receipt1,
 *  pin a4738e7f). Gate order is load-bearing (C14): source-RL → auth →
 *  payer-RL → sigHash replay insert → record lookups → chain probe.
 *  Errors are uniform `{error}` — never reveal payment existence.
 *  Verdicts (§7): delivered (UsageRecord) / pending (verified window
 *  open, Retry-After) / credited (recon refund row) / not_found.
 *  arc-audit fixes (282-6): recon lookup precedes the chain probe for
 *  every state (H1); committed-without-UR seeds needs_enrichment, the
 *  worker re-verifies delivery before promotion (C3); the self-settle
 *  rail probes the tx itself and only pays OUR payTo (C2). */
import { Hono } from "hono";
import { encodePaymentResponseHeader } from "@x402/core/http";
import type { RefundRecordRow, UsageRecordStore } from "@agentbadge/database";

import { resolveClientIp } from "../../middleware/rate-limit.js";
import type { RateLimitStore } from "../../middleware/rate-limit.js";
import { lookupByPaymentIdentity } from "../../lib/refund-log.js";
import type { RefundLog } from "../../lib/refund-log.js";
import {
  parseAuthHeader,
  verifyReceiptPullAuth,
  type AuthOutcome,
} from "../../lib/x402-receipt/auth.js";
import type { ReceiptPullChain } from "../../lib/x402-receipt/chain.js";
import type { ReceiptAuthChain } from "../../lib/x402-receipt/auth.js";
import type { ReceiptPullStores } from "@agentbadge/database";
import {
  credited,
  creditBody,
  fail,
  parseQuery,
  RECEIPT_VERSION,
  rlHit,
} from "../../lib/x402-receipt/pull-helpers.js";

const RETRY_AFTER_SEC = "15";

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
  /** THIS seller's receiving address — the self-settle tx probe only
   *  credits transfers that paid US (arc-audit C2). */
  payTo?: string;
  /** Canonical origin the client signs (M3: Host header is advisory
   *  and breaks behind TLS-terminating proxies — pin it). */
  origin?: string;
  /** Asset string for delivered rows (USDC address on the network). */
  asset?: string;
  rl?: { source: RateLimitStore; payer: RateLimitStore; rpc: RateLimitStore };
  rlMax?: { source?: number; payer?: number; rpc?: number };
  rlWindowMs?: number;
  nowSec?: () => number;
}

export function createX402ReceiptRoutes(
  depsOrGet: X402ReceiptDeps | (() => X402ReceiptDeps),
) {
  const app = new Hono();
  const live = () =>
    typeof depsOrGet === "function" ? depsOrGet() : depsOrGet;

  // arc-audit M1: uncaught throws (store down, unexpected shapes) must
  // keep the uniform-error contract — never a non-JSON 500.
  app.onError((err, c) => {
    console.warn(
      "x402-receipt handler error",
      err instanceof Error ? err.message : String(err),
    );
    return c.json({ error: "service_unavailable" }, 503);
  });

  app.get("/.well-known/x402-receipt", async (c) => {
    const deps = live();
    c.header("Cache-Control", "no-store"); // payer-authed mutable state
    const rlWindowMs = deps.rlWindowMs ?? 60_000;
    const rlMax = {
      source: deps.rlMax?.source ?? 60,
      payer: deps.rlMax?.payer ?? 30,
      rpc: deps.rlMax?.rpc ?? 10,
    };
    const rl429 = () => {
      c.header("Retry-After", RETRY_AFTER_SEC);
      return fail(c, 429, "rate_limited");
    };
    const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
    // 1-2: uniform 400, then source RL by client IP.
    const query = parseQuery(c);
    if (!query) return fail(c, 400, "invalid_request");
    const srcIp = resolveClientIp(c);
    if (deps.rl) {
      const n = await rlHit(deps.rl.source, `src:${srcIp}`, rlWindowMs);
      if (n > rlMax.source) return rl429();
    }

    // 3: auth — every failure collapses onto one 401 (payment
    // existence is never a signal the client can read). M3: the
    // signed origin is pinned by config when present — the Host
    // header is advisory and wrong behind TLS-terminating proxies.
    const auth = parseAuthHeader(c.req.header("X402-Receipt-Auth"));
    if (!auth) return fail(c, 401, "unauthorized");
    const origin = deps.origin ?? new URL(c.req.url).origin;
    let verdict: AuthOutcome;
    try {
      verdict = await verifyReceiptPullAuth({
        query,
        auth,
        origin,
        nowSec: nowSec(),
        ...(deps.authChain ? { chain: deps.authChain } : {}),
      });
    } catch {
      return fail(c, 401, "unauthorized");
    }
    // M2: a 1271 probe costs RPC — charge the rpc bucket (keyed on the
    // SOURCE, not query.payer — the payer field is attacker-chosen).
    if (verdict.probedContract && deps.rl) {
      const n = await rlHit(deps.rl.rpc, `rpc-auth:${srcIp}`, rlWindowMs);
      if (n > rlMax.rpc) return rl429();
    }
    if (!verdict.ok) return fail(c, 401, "unauthorized");

    // 4-5: payer RL, then atomic replay-cache insert (conflict → 401).
    if (deps.rl) {
      const n = await rlHit(deps.rl.payer, `payer:${query.payer}`, rlWindowMs);
      if (n > rlMax.payer) return rl429();
    }
    // M8: retention past expiresAt + skew margin — a sweeper must not
    // free a signature another instance still considers fresh.
    const sigOk = await deps.stores.pullSigs.insert(
      verdict.sigHash,
      auth.expiresAt * 1000 + 120_000,
    );
    if (!sigOk) return fail(c, 401, "unauthorized");

    const base = {
      version: RECEIPT_VERSION,
      network: query.network,
      payer: query.payer,
      nonce: query.nonce,
    };
    const creditedBody = (
      row: RefundRecordRow,
      status: string,
      extra: Record<string, unknown> = {},
    ) => c.json(creditBody({ base, row, status, asset: deps.asset, extra }));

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
      // committed without a usage row = the anomaly C8 counts — and an
      // HONEST anomaly state (arc-audit C3): the worker re-checks the
      // UsageRecord at promotion and voids the row if delivery landed.
      console.warn(
        "verified_committed_without_usage_record",
        JSON.stringify({ network: query.network, payer: query.payer, nonce: query.nonce }),
      );
      const { row, status } = await credited(
        deps.stores.refundRecords,
        query,
        "verified_committed",
        {
          amountAtomic: vp.amountAtomic,
          asset: vp.asset,
          paymentTx: vp.paymentTx,
        },
      );
      return creditedBody(row, status, { resource: vp.resource, amount: vp.amountAtomic });
    }

    // 8: recon lookup for EVERY remaining state (arc-audit H1) — a
    // refund record must answer before the chain probe; a swept or
    // refused verified row, a self-settle tx, or an RPC outage can
    // otherwise hide an existing debt behind not_found/503.
    const hit = await lookupByPaymentIdentity({
      store: deps.stores.refundRecords,
      legacy: deps.legacyRefunds,
      network: query.network,
      payer: query.payer,
      nonce: query.nonce,
    });
    if (hit?.kind === "recon") {
      return creditedBody(hit.row, hit.row.state, { resource: vp?.resource });
    }
    if (hit?.kind === "legacy") {
      const r = hit.record;
      return c.json({
        ...base,
        verdict: "credited",
        ...(r.paymentTx ? { tx: r.paymentTx } : {}),
        resource: vp?.resource,
        amount: r.amountAtomic,
        asset: r.asset ?? deps.asset,
        credit: { kind: "refund", status: r.status },
      });
    }

    // 9: chain probe on the configured network only — other
    // networks can only mean "not ours" → not_found.
    if (deps.chain && query.network === deps.chainCaip2) {
      if (deps.rl) {
        const n = await rlHit(deps.rl.rpc, `rpc:${query.payer}`, rlWindowMs);
        if (n > rlMax.rpc) return rl429();
      }
      const state = await deps.chain.authorizationState(
        query.payer as `0x${string}`,
        query.nonce as `0x${string}`,
      );
      if (state === "unavailable") return fail(c, 503, "service_unavailable");
      if (state === "used") {
        const { row, status } = await credited(
          deps.stores.refundRecords,
          query,
          "chain_used",
        );
        return creditedBody(row, status, { resource: vp?.resource });
      }
      // H1 self-settle rail: the nonce IS the broadcast txHash —
      // authorizationState is always unused for it, so probe the tx
      // itself. Only a successful TwA paying OUR payTo counts (C2).
      const ev = await deps.chain.settlementEvidence(
        query.nonce as `0x${string}`,
      );
      if (ev) {
        const status = await deps.chain.receiptStatus(
          query.nonce as `0x${string}`,
        );
        if (
          status === "success" &&
          ev.authorizer.toLowerCase() === query.payer &&
          (!deps.payTo || ev.to.toLowerCase() === deps.payTo.toLowerCase())
        ) {
          const { row, status: s } = await credited(
            deps.stores.refundRecords,
            query,
            "chain_used",
            {
              paymentTx: query.nonce,
              amountAtomic: ev.amountAtomic.toString(),
              asset: deps.asset,
            },
          );
          return creditedBody(row, s, { resource: vp?.resource });
        }
      }
    }
    return c.json({ ...base, verdict: "not_found", credit: null });
  });
  return app;
}
