/**
 * SLICE-234-47: POST /api/eaas/verdicts — extracted from eaas-api.ts
 * (300-line cap), mirroring the eaas-evaluate.ts split pattern.
 *
 * When deps.seamForPrice is wired the x402 path rides the two-phase
 * settle seam instead of the legacy atomic middleware: verify → pending
 * verified row → successful verdict → commit() + UsageRecord; issuance
 * failure → refuse() charged:false. This is what puts (network,payer,nonce)
 * into verified_payments/usageRecords so /.well-known/x402-receipt never
 * answers not_found for paid+delivered work (prod F6, dogfood-282).
 *
 * Async semantics preserved: async = charged-at-accept (commit before
 * the 202), sync = commit only after the successful verdict. Legacy
 * atomic middleware remains the fallback when no seam is provided.
 */

import type { Context, Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { SettleOutcomeError } from "../../lib/x402-settle-seam";
import { accessBodyHash } from "../../middleware/agent-auth";
import {
  eaasQuotaGate,
} from "../../lib/eaas/subscription";
import {
  issueVerdict,
  type EaasServiceDeps,
} from "../../lib/eaas/index";
import {
  consumerKey,
  createRateLimiter,
  EXPENSIVE_POLICIES,
  parseBody,
  type EaasVariables,
  type ParsedVerdictRequest,
} from "../../lib/eaas/request";
import { respondAsync } from "../../lib/eaas/requests";
import { verifyReceipt } from "../../lib/verify/receipt";
import type { PaymentMiddleware } from "../identity/identity";
import { bazaarExtensionFor } from "../../lib/service-catalog/bazaar";
import type { EaasRoutesDeps } from "./eaas-api";

/** D-282-CN-9 typed settle-outcome response — same contract as
 *  eaas-evaluate: definitive → honest 402 re-challenge; unknown →
 *  503+Retry-After, never pay-again semantics. */
function settleFailureResponse(c: Context, err: unknown, where: string) {
  if (err instanceof SettleOutcomeError && err.kind === "definitive") {
    console.error(`eaas-verdicts: ${where} — settle definitively failed`, {
      error: err.message,
    });
    return c.json({ error: "payment required" }, 402);
  }
  console.error(`eaas-verdicts: ${where} — settlement outcome unknown`, {
    error: err instanceof Error ? err.message : String(err),
  });
  c.header("Retry-After", "15");
  return c.json({ error: "settlement_unavailable" }, 503);
}

export function registerVerdictPostRoute(
  routes: Hono<{ Variables: EaasVariables }>,
  deps: EaasRoutesDeps,
  serviceDeps: EaasServiceDeps,
  limiter: ReturnType<typeof createRateLimiter>,
): void {
  // Payment middleware per policy tier — keyed by SKU (179-3: the
  // extension differs per SKU even when prices coincide).
  const paymentCache = new Map<string, PaymentMiddleware>();
  const paymentFor = (policy: string): PaymentMiddleware => {
    const expensive = EXPENSIVE_POLICIES.has(policy);
    const skuId = expensive ? "eaas:readiness-scan" : "eaas:verdict";
    let mw = paymentCache.get(skuId);
    if (!mw) {
      mw = deps.paymentForPrice(expensive ? deps.scanUsd : deps.verdictUsd, {
        extensions: bazaarExtensionFor(skuId),
      });
      paymentCache.set(skuId, mw);
    }
    return mw;
  };

  routes.post(
    "/api/eaas/verdicts",
    describeRoute({
      description:
        "Issue a signed EIP-712 verdict artifact for a deliverable (x402 pay-per-verdict)",
      responses: {
        200: { description: "Signed VerdictArtifact" },
        400: { description: "Invalid request (unknown policy, missing expectedHash, oversize data)" },
        402: { description: "Payment required (x402)" },
        429: { description: "Rate limit exceeded" },
      },
    }),
    async (c, next) => {
      await accessBodyHash(c); // 234-21: hash raw body before parseBody consumes it
      const parsed = await parseBody(c, deps.maxBytes, deps.registry);
      if (parsed instanceof Response) return parsed;
      c.set("eaasReq", parsed); return next();
    },
    async (c, next) => {
      if (!limiter.allow(consumerKey(c))) {
        return c.json({ error: "rate limit exceeded" }, 429);
      }
      return next();
    },
    eaasQuotaGate({
      quota: deps.quota,
      policy: (c) => (c.get("eaasReq") as ParsedVerdictRequest).policy,
      fallback: async (c, next) => {
        const policy = (c.get("eaasReq") as ParsedVerdictRequest).policy;
        if (!deps.seamForPrice) return paymentFor(policy)(c, next);
        // SLICE-234-47: two-phase path — verify now, settle post-verdict.
        const expensive = EXPENSIVE_POLICIES.has(policy);
        const skuId = expensive ? "eaas:readiness-scan" : "eaas:verdict";
        const seam = deps.seamForPrice(
          expensive ? deps.scanUsd : deps.verdictUsd,
          skuId,
        );
        const handle = await seam(c);
        if (!handle) {
          return c.json({ error: "payment required" }, 402);
        }
        c.set("paymentHandle", handle);
        c.set("payment", {
          payer: handle.payer,
          ...(handle.selfSettled
            ? { transaction: handle.selfSettled.tx }
            : {}),
        });
        return next();
      },
    }),
    async (c) => {
      const req = c.get("eaasReq");
      const payment = c.get("payment");
      const handle = c.get("paymentHandle");
      const paymentTx = () =>
        handle?.selfSettled?.tx ?? payment?.transaction;
      const run = () =>
        issueVerdict(
          {
            policy: req.policy,
            deliverable: req.deliverable,
            deliverableUri: req.deliverableUri,
            expectedHash: req.expectedHash,
            nonce: req.nonce,
            consumerWallet: payment?.payer,
            paymentTx: paymentTx(),
          },
          serviceDeps,
        ).then((r) => r.artifact);

      // SLICE-154-6: async mode — payment committed before the 202
      // (charged-at-accept, D-181-3 contract documented on evaluate).
      if (req.async && handle && deps.async_) {
        try {
          await handle.commit();
        } catch (err) {
          return settleFailureResponse(c, err, "async accept");
        }
      }
      const early = respondAsync(c, deps.async_, {
        isAsync: req.async,
        kind: "verdict",
        ...(payment?.payer ? { wallet: payment.payer } : {}),
        ...(req.webhookUrl ? { webhookUrl: req.webhookUrl } : {}),
        run,
      });
      if (early) return early;

      const t0 = Date.now();
      try {
        const result = await issueVerdict(
          {
            policy: req.policy,
            deliverable: req.deliverable,
            deliverableUri: req.deliverableUri,
            expectedHash: req.expectedHash,
            nonce: req.nonce,
            consumerWallet: payment?.payer,
            paymentTx: paymentTx(),
          },
          serviceDeps,
        );
        // Work succeeded → settle the verified payment (two-phase path).
        if (handle) {
          try {
            await handle.commit();
          } catch (err) {
            return settleFailureResponse(c, err, "post-verdict commit");
          }
        }
        deps.async_?.metrics.observeVerdict(Date.now() - t0);
        return c.json({
          artifact: result.artifact,
          duplicate: result.duplicate,
          ...verifyReceipt(result.artifact.verdictId), // 180-4 inline receipt
        });
      } catch (e) {
        // D-181-3: refusal paths never charge on the two-phase path —
        // an issuance failure produces no artifact, so no fee is honest.
        if (handle) {
          return handle.refuse(
            "execution_failed",
            e instanceof Error ? e.message : String(e),
          );
        }
        throw e;
      }
    },
  );
}
