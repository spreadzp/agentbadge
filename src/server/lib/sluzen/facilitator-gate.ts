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
 *
 * CONSTRAINT (review 210-5): the handler runs BEFORE the settle submit —
 * a future non-idempotent handler (mint, write) would commit its side
 * effect even if settle later fails (402/5xx/timeout). Keep handlers
 * pure/idempotent until the ordering is revisited; payment is bound to
 * `resource` only, not to query parameters.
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
  /**
   * Expected CAIP-2 network of the settled payment (e.g. "xrpl:1").
   * When set, a settlement reporting a different numeral fails closed —
   * a payment on the wrong rail is never a success. The generic SDK
   * label "XRPL" (its 409-recovery default when the facilitator omits
   * the numeral) is accepted for any xrpl:N expectation — the signature
   * itself is bound to the challenge's declared network.
   */
  expectedNetwork?: string;
}

function networkMatches(got: string | undefined, expected: string): boolean {
  if (!got) return false;
  return got === expected || (expected.startsWith("xrpl:") && got === "XRPL");
}

/** Max PAYMENT-SIGNATURE bytes accepted — bigger never reaches upstream. */
const MAX_SIGNATURE_LEN = 16_384;

/**
 * fetchFn wrapped with an AbortController timeout — fail-closed budget.
 * The timer stays armed through the body read (audit H1): fetch resolves
 * on headers, so a stalled/trickled body must hit the same budget as a
 * stalled connect. Body is buffered (facilitator payloads are small JSON)
 * and re-materialized so callers see an ordinary Response.
 * redirect:"error" — a cross-origin redirect must never forward
 * PAYMENT-SIGNATURE (undici strips only Authorization).
 */
function withTimeout(base: typeof fetch, timeoutMs: number): typeof fetch {
  const wrapped = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const upstream = init?.signal;
    const onUpstreamAbort = () => ctrl.abort();
    if (upstream) {
      if (upstream.aborted) ctrl.abort();
      else upstream.addEventListener("abort", onUpstreamAbort, {
        once: true,
      });
    }
    // .then(...) defers base() so a synchronous throw still hits .finally.
    return Promise.resolve()
      .then(async () => {
        const res = await base(input, {
          ...init,
          signal: ctrl.signal,
          redirect: "error",
        });
        // Race the body read against the abort directly — real undici aborts
        // an in-flight body download, but an uncooperative fetchFn could
        // return a stream that never honours the signal; the race still
        // fails closed on the timer. Checking .aborted first covers a
        // fetchFn that resolved after the abort already fired — an
        // addEventListener on an aborted signal would never fire.
        const body = await Promise.race([
          res.arrayBuffer(),
          new Promise<never>((_, reject) => {
            const onAbort = () =>
              reject(new DOMException("Body read timed out", "TimeoutError"));
            if (ctrl.signal.aborted) return onAbort();
            ctrl.signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        // 101/204/205/304 forbid a body — Response() throws on one.
        const NULL_BODY = new Set([101, 204, 205, 304]);
        return new Response(NULL_BODY.has(res.status) ? null : body, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      })
      .finally(() => {
        clearTimeout(timer);
        upstream?.removeEventListener("abort", onUpstreamAbort);
      });
  };
  return wrapped as typeof fetch;
}

function unavailable(c: Context, callId?: string, cause?: string): Response {
  logger.warn("sluzen gate: facilitator unavailable", { callId, cause });
  return c.json(
    { error: "sluzen_unavailable", ...(callId ? { callId } : {}) },
    503,
    { "Retry-After": "30", "Cache-Control": "no-store" },
  );
}

export function createSluzenGate(opts: SluzenGateOptions): MiddlewareHandler {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const fetchFn = withTimeout(opts.fetchFn ?? fetch, timeoutMs);

  return async (c) => {
    // Hono routes HEAD to the GET handler — a signed HEAD would settle a
    // payment and discard the body. Paid surface is GET-only.
    if (c.req.method !== "GET") {
      return c.json({ error: "method_not_allowed" }, 405, { Allow: "GET", "Cache-Control": "no-store" });
    }
    const call = { apiBase: opts.apiBase, resource: opts.resource, fetchFn };
    const paymentSignature = c.req.header("PAYMENT-SIGNATURE");
    const noStore = { "Cache-Control": "no-store" };

    // Oversized/junk signatures never reach the facilitator (audit M1).
    if (paymentSignature && paymentSignature.length > MAX_SIGNATURE_LEN) {
      return c.json({ error: "payment_invalid" }, 402, noStore);
    }

    if (!paymentSignature) {
      try {
        const ch = await facilitatorChallenge(call);
        logger.info("sluzen gate: challenge issued", { callId: ch.callId });
        return c.json(
          { error: "payment_required", ...(ch.callId ? { callId: ch.callId } : {}) },
          402,
          { "PAYMENT-REQUIRED": ch.paymentRequired, ...noStore },
        );
      } catch (e) {
        const status = e instanceof FacilitatorRequestError ? e.status : 0;
        const callId = e instanceof FacilitatorRequestError ? e.callId : undefined;
        if (!(e instanceof FacilitatorRequestError)) {
          logger.warn("sluzen gate: challenge transport error", { error: String(e) });
        }
        return unavailable(c, callId, `challenge status ${status}`);
      }
    }

    // handlerFailed distinguishes a real handler throw (pre-submit, caller
    // not charged per terms §2.1) from a mid-settle transport failure where
    // the ledger state is unknown (audit H2).
    let handlerFailed = false;
    try {
      const settled = await facilitatorSettle({
        ...call,
        paymentSignature,
        handler: async () => {
          try {
            return await opts.handler(c);
          } catch (e) {
            handlerFailed = true;
            throw e;
          }
        },
      });
      if (opts.expectedNetwork && !networkMatches(settled.network, opts.expectedNetwork)) {
        logger.error("sluzen gate: settled on wrong network — refusing", {
          expected: opts.expectedNetwork,
          got: settled.network,
          callId: settled.callId,
          txHash: settled.txHash,
        });
        return unavailable(c, settled.callId, `network ${settled.network} != ${opts.expectedNetwork}`);
      }
      logger.info("sluzen gate: settled", {
        callId: settled.callId,
        txHash: settled.txHash,
        network: settled.network,
      });
      return c.json(settled.body as Record<string, unknown>, 200, {
        // success/transaction/network mirror the x402 settlement-response
        // shape; callId/txHash are the Sluzen-native names.
        "PAYMENT-RESPONSE": Buffer.from(
          JSON.stringify({
            success: true,
            transaction: settled.txHash,
            txHash: settled.txHash,
            network: settled.network,
            callId: settled.callId,
          }),
        ).toString("base64"),
        ...noStore,
      });
    } catch (e) {
      if (handlerFailed) {
        // Handler threw before the SDK POSTed — nothing was submitted, so
        // the caller was never charged (Sluzen terms §2.1).
        logger.error("sluzen gate: handler failed pre-settle", { error: String(e) });
        return c.json({ error: "resource_unavailable" }, 503, { "Retry-After": "10", ...noStore });
      }
      if (e instanceof FacilitatorRequestError) {
        const callId = e.callId ? { callId: e.callId } : {};
        // Operator faults (bad issuer creds, unregistered resource) are OUR
        // problem, not the payer's — log loudly, answer 503 (audit M4).
        if (e.status === 401 || e.status === 403 || e.status === 404) {
          logger.error("sluzen gate: operator fault", {
            status: e.status,
            reason: e.reason,
            callId: e.callId,
          });
          return unavailable(c, e.callId, `operator fault ${e.status}`);
        }
        // Replay of an already-settled payment — honest signal to the caller.
        // Raw 409 reaching us means settled under a different call, or a
        // cross-process/restart retry the SDK cache could not absorb.
        if (e.status === 409) {
          logger.info("sluzen gate: replay rejected", { reason: e.reason, callId: e.callId });
          return c.json({ error: "payment_already_settled", ...callId }, 409, noStore);
        }
        // Remaining 4xx = client faults (malformed/invalid payment) → 402.
        // Raw facilitator reason strings stay server-side (audit M5).
        if (e.status >= 400 && e.status < 500 && e.status !== 429) {
          logger.info("sluzen gate: payment rejected", { status: e.status, reason: e.reason, callId: e.callId });
          return c.json({ error: "payment_invalid", ...callId }, 402, noStore);
        }
        return unavailable(c, e.callId, `settle status ${e.status} ${e.reason}`);
      }
      // Non-SDK throw after the signature was presented (timeout abort,
      // transport error, parse failure): the ledger state is UNKNOWN — the
      // facilitator may already have submitted. settlement_unknown is a
      // distinct honest code (audit H2): caller must NOT blind-retry with a
      // fresh payment — query callId/txHash first.
      logger.error("sluzen gate: settle transport failure — ledger state unknown", { error: String(e) });
      return c.json(
        { error: "settlement_unknown", hint: "payment may have settled; check callId before retrying" },
        503,
        { "Retry-After": "30", ...noStore },
      );
    }
  };
}
