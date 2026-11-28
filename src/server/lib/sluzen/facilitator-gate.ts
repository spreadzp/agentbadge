/**
 * Sluzen XRPL facilitator gate (EPIC-210, D-210-3/D-210-4).
 *
 * Unpaid → facilitatorChallenge → 402 PAYMENT-REQUIRED.
 * Signed → facilitatorSettle({handler}) — handler runs BEFORE submit;
 *          throw → no charge (Sluzen terms §2.1). settled.body → response.
 * Sluzen down/timeout/5xx/429 → fail-closed 503 sluzen_unavailable.
 *          NO challenge caching (nonce is per-request), NO rail fallback.
 * 409 payment_already_settled → passed through to the caller. SDK≥1.7.2
 *          recovers tx_replay/nonce_replay 409s with a txHash into a 200
 *          (same-process signature replay returns the cached settlement), so
 *          a raw 409 here means "settled under a different call" — a real
 *          double-charge attempt, not a ledger retry.
 *
 * The gate is a pure factory: apiBase/resource/timeout/handler/fetchFn are
 * injected so tests mock the network via fetchFn and the handler is a plain
 * function (Hono next() does not return a body).
 */

import type { Context, MiddlewareHandler } from "hono";
import {
  facilitatorChallenge,
  facilitatorSettle,
  FacilitatorRequestError,
} from "@sluzen/sdk";
import { logger } from "@agentbadge/passport/logger";

export interface SluzenGateOptions {
  /** Sluzen facilitator API base, e.g. https://api.sluzen.network */
  apiBase: string;
  /** Absolute https URL registered at Sluzen (SLUZEN_RESOURCE_URL). */
  resource: string;
  /** Fail-closed budget per facilitator call (default 8000). */
  timeoutMs?: number;
  /** Business function producing the paid resource body. Runs pre-submit. */
  handler: (c: Context) => unknown | Promise<unknown>;
  /** Network injection point for tests. */
  fetchFn?: typeof fetch;
}

/** fetchFn wrapped with an AbortController timeout — fail-closed budget. */
function withTimeout(base: typeof fetch, timeoutMs: number): typeof fetch {
  const wrapped = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const upstream = init?.signal;
    if (upstream) {
      if (upstream.aborted) ctrl.abort();
      else upstream.addEventListener("abort", () => ctrl.abort(), {
        once: true,
      });
    }
    // .then(...) defers base() so a synchronous throw still hits .finally.
    return Promise.resolve()
      .then(() => base(input, { ...init, signal: ctrl.signal }))
      .finally(() => clearTimeout(timer));
  };
  return wrapped as typeof fetch;
}

function unavailable(c: Context, callId?: string, cause?: string): Response {
  logger.warn("sluzen gate: facilitator unavailable", { callId, cause });
  return c.json(
    { error: "sluzen_unavailable", ...(callId ? { callId } : {}) },
    503,
    { "Retry-After": "30" },
  );
}

export function createSluzenGate(opts: SluzenGateOptions): MiddlewareHandler {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const fetchFn = withTimeout(opts.fetchFn ?? fetch, timeoutMs);

  return async (c) => {
    const call = { apiBase: opts.apiBase, resource: opts.resource, fetchFn };
    const paymentSignature = c.req.header("PAYMENT-SIGNATURE");

    if (!paymentSignature) {
      try {
        const ch = await facilitatorChallenge(call);
        logger.info("sluzen gate: challenge issued", { callId: ch.callId });
        return c.json(
          { error: "payment_required", ...(ch.callId ? { callId: ch.callId } : {}) },
          402,
          { "PAYMENT-REQUIRED": ch.paymentRequired },
        );
      } catch (e) {
        const status = e instanceof FacilitatorRequestError ? e.status : 0;
        const callId = e instanceof FacilitatorRequestError ? e.callId : undefined;
        return unavailable(c, callId, `challenge status ${status}`);
      }
    }

    try {
      const settled = await facilitatorSettle({
        ...call,
        paymentSignature,
        handler: () => opts.handler(c),
      });
      logger.info("sluzen gate: settled", {
        callId: settled.callId,
        txHash: settled.txHash,
        network: settled.network,
      });
      return c.json(settled.body as Record<string, unknown>, 200, {
        "PAYMENT-RESPONSE": Buffer.from(
          JSON.stringify({
            callId: settled.callId,
            txHash: settled.txHash,
            network: settled.network,
          }),
        ).toString("base64"),
      });
    } catch (e) {
      if (e instanceof FacilitatorRequestError) {
        const callId = e.callId ? { callId: e.callId } : {};
        // Replay of an already-settled payment — honest signal to the caller.
        if (e.status === 409) {
          logger.info("sluzen gate: replay rejected", { reason: e.reason, callId: e.callId });
          return c.json({ error: "payment_already_settled", reason: e.reason, ...callId }, 409);
        }
        // Challenge-level reject (invalid payment) → fresh 402 via caller retry.
        if (e.status === 402) {
          return c.json({ error: "payment_invalid", reason: e.reason, ...callId }, 402);
        }
        // Other 4xx (400 missing/malformed signature, 404 unknown resource)
        // are CLIENT faults — never blame the facilitator with 503.
        if (e.status >= 400 && e.status < 500 && e.status !== 429) {
          return c.json({ error: "payment_invalid", reason: e.reason, ...callId }, 402);
        }
        return unavailable(c, e.callId, `settle status ${e.status} ${e.reason}`);
      }
      // Handler threw — SDK never submitted → caller not charged (terms §2.1).
      logger.error("sluzen gate: handler failed pre-settle", { error: String(e) });
      return c.json({ error: "resource_unavailable" }, 503, { "Retry-After": "10" });
    }
  };
}
