/**
 * Sluzen facilitator gate — unit tests on injected fetchFn (EPIC-210-2).
 * Mocks reproduce the real @sluzen/sdk endpoint contract:
 *   POST /facilitator/challenge → 402 + PAYMENT-REQUIRED header
 *   POST /facilitator/settle    → 200 {txHash, network, callId} | 409 | 402 | 5xx
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { clearFacilitatorSettleCache } from "@sluzen/sdk";
import { createSluzenGate } from "../../../src/server/lib/sluzen/facilitator-gate";

const API_BASE = "https://api.sluzen.network";
const RESOURCE = "https://staging.agentbadge.xyz/api/sluzen-pilot";
const PAYMENT_REQUIRED = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "xrpl:1",
        asset: "XRP",
        payTo: "rIssuerAddr",
        maxAmountRequired: "100",
        extra: { nonce: "n1", callId: "call-1", memoType: "sluzen/challenge-nonce" },
      },
    ],
    resource: RESOURCE,
  }),
).toString("base64");

interface MockCall {
  url: string;
  method: string;
  body?: unknown;
}

/** fetchFn factory: route → Response | Error | "hang". */
function mockFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: MockCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    for (const [path, responder] of Object.entries(routes)) {
      if (url.endsWith(path)) return responder();
    }
    return new Response(JSON.stringify({ error: "unmocked" }), { status: 500 });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function app(gateOpts: Parameters<typeof createSluzenGate>[0]) {
  const a = new Hono();
  a.get("/api/sluzen-pilot", createSluzenGate(gateOpts));
  return a;
}

const okHandler = () => ({ ok: true, pilot: "sluzen-xrpl" });

function challengeOk() {
  return () =>
    new Response(JSON.stringify({ callId: "call-1" }), {
      status: 402,
      headers: { "PAYMENT-REQUIRED": PAYMENT_REQUIRED },
    });
}
function settleOk() {
  return () =>
    new Response(JSON.stringify({ success: true, txHash: "TXHASH123", network: "xrpl:1", callId: "call-1" }), { status: 200 });
}

describe("sluzen facilitator gate", () => {
  // SDK≥1.7.2 keeps in-process settle caches keyed by paymentSignature —
  // drop them so tests stay isolated even when signatures repeat.
  beforeEach(() => clearFacilitatorSettleCache());

  it("402 without signature: PAYMENT-REQUIRED header + xrpl:1 accepts", async () => {
    const { fn, calls } = mockFetch({ "/facilitator/challenge": challengeOk() });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot");
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBe(PAYMENT_REQUIRED);
    const decoded = JSON.parse(atob(PAYMENT_REQUIRED));
    expect(decoded.accepts[0].network).toBe("xrpl:1");
    expect(calls[0].url).toBe(`${API_BASE}/facilitator/challenge`);
    expect(calls[0].body).toEqual({ resource: RESOURCE });
  });

  it("settle: handler runs BEFORE /settle submit; settled body returned with PAYMENT-RESPONSE", async () => {
    const order: string[] = [];
    const { fn, calls } = mockFetch({
      "/facilitator/settle": () => {
        order.push("settle");
        return settleOk()();
      },
    });
    const res = await app({
      apiBase: API_BASE,
      resource: RESOURCE,
      fetchFn: fn,
      handler: () => {
        order.push("handler");
        return okHandler();
      },
    }).request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-settle" } });
    expect(res.status).toBe(200);
    expect(order).toEqual(["handler", "settle"]);
    expect(await res.json()).toEqual(okHandler());
    const pr = JSON.parse(atob(res.headers.get("PAYMENT-RESPONSE")!));
    expect(pr).toMatchObject({ txHash: "TXHASH123", network: "xrpl:1", callId: "call-1" });
    expect(calls[0].body).toMatchObject({ resource: RESOURCE, paymentSignature: "sig-settle" });
  });

  it("handler throw → settle POST never happens → caller not charged", async () => {
    const { fn, calls } = mockFetch({ "/facilitator/settle": settleOk() });
    const res = await app({
      apiBase: API_BASE,
      resource: RESOURCE,
      fetchFn: fn,
      handler: () => {
        throw new Error("boom");
      },
    }).request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-handler-throw" } });
    expect(res.status).toBe(503);
    // H2 attribution: a real handler throw is resource_unavailable, not
    // the "ledger unknown" settlement_unknown used for transport failures.
    expect((await res.json()).error).toBe("resource_unavailable");
    expect(calls.filter((c) => c.url.endsWith("/facilitator/settle"))).toHaveLength(0);
  });

  it("409 replay → 409 payment_already_settled", async () => {
    const { fn } = mockFetch({
      "/facilitator/settle": () =>
        new Response(JSON.stringify({ cause: "payment_already_settled" }), { status: 409 }),
    });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-409" } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("payment_already_settled");
  });

  it("409 tx_replay + txHash → SDK recovers to 200 (no double ledger submit)", async () => {
    // SDK≥1.7.2: ledger-level replay carrying the original txHash is a
    // successful dedupe — caller gets 200 + PAYMENT-RESPONSE txHash, handler
    // body is produced locally, no second submit. Only payment_already_settled
    // (settled under a different call) surfaces as raw 409.
    const { fn } = mockFetch({
      "/facilitator/settle": () =>
        new Response(
          JSON.stringify({ cause: "tx_replay", txHash: "TXREPLAY1", network: "xrpl:1", callId: "call-2" }),
          { status: 409 },
        ),
    });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-tx-replay" } });
    expect(res.status).toBe(200);
    const pr = JSON.parse(atob(res.headers.get("PAYMENT-RESPONSE")!));
    expect(pr).toMatchObject({ txHash: "TXREPLAY1", callId: "call-2" });
  });

  it("same-signature retry → cached settlement, no second /settle POST", async () => {
    // SDK≥1.7.2 same-process dedupe: second request with the same signature
    // returns the cached settlement without hitting the facilitator again.
    const { fn, calls } = mockFetch({ "/facilitator/settle": settleOk() });
    const a = app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn });
    const first = await a.request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-dedupe" } });
    const second = await a.request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-dedupe" } });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls.filter((c) => c.url.endsWith("/facilitator/settle"))).toHaveLength(1);
  });

  it.each([
    ["challenge 5xx", () => new Response("{}", { status: 500 }), "/api/sluzen-pilot", {}],
    ["challenge 429 quota", () => new Response("{}", { status: 429 }), "/api/sluzen-pilot", {}],
  ])("Sluzen %s → 503 sluzen_unavailable + Retry-After", async (_n, responder, url) => {
    const { fn } = mockFetch({ "/facilitator/challenge": responder });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn }).request(url);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect((await res.json()).error).toBe("sluzen_unavailable");
  });

  it("settle 5xx → 503 fail-closed (handler already ran but caller not charged)", async () => {
    const { fn } = mockFetch({ "/facilitator/settle": () => new Response("{}", { status: 500 }) });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-5xx" } });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("sluzen_unavailable");
  });

  it("challenge network error → 503 fail-closed", async () => {
    const { fn } = mockFetch({
      "/facilitator/challenge": () => {
        throw new TypeError("fetch failed");
      },
    });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot");
    expect(res.status).toBe(503);
  });

  it("oversized PAYMENT-SIGNATURE → 402 without touching upstream (review M1)", async () => {
    const { fn, calls } = mockFetch({ "/facilitator/settle": settleOk() });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "x".repeat(20_000) } });
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe("payment_invalid");
    expect(calls).toHaveLength(0);
  });

  it("settle 404 (unregistered resource) → 503 operator fault, NOT 402 (review M4)", async () => {
    // A 404 on settle means OUR route registration is broken — mapping it to
    // payment_invalid would blame the payer for operator misconfig.
    const { fn } = mockFetch({
      "/facilitator/settle": () =>
        new Response(JSON.stringify({ cause: "resource_not_found" }), { status: 404 }),
    });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-404" } });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("sluzen_unavailable");
  });

  it("settle transport error → 503 settlement_unknown (ledger state unknown), NOT resource_unavailable (review H2)", async () => {
    // fetch throwing mid-settle is NOT a handler fault — the facilitator may
    // already have submitted the payment, so the caller must not read this as
    // "not charged", and must not blind-retry with a fresh payment.
    const { fn } = mockFetch({
      "/facilitator/settle": () => {
        throw new TypeError("fetch failed");
      },
    });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-transport" } });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("settlement_unknown");
  });

  it("signed HEAD → 405 (Hono routes HEAD to GET; a settle must not fire)", async () => {
    const { fn, calls } = mockFetch({ "/facilitator/settle": settleOk() });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { method: "HEAD", headers: { "PAYMENT-SIGNATURE": "sig-head" } });
    expect(res.status).toBe(405);
    expect(calls).toHaveLength(0);
  });

  it("settled on wrong network → 503 fail-closed (expectedNetwork)", async () => {
    const { fn } = mockFetch({
      "/facilitator/settle": () =>
        new Response(JSON.stringify({ success: true, txHash: "TXW", network: "xrpl:0", callId: "c-w" }), { status: 200 }),
    });
    const res = await app({
      apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn, expectedNetwork: "xrpl:1",
    }).request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-wrongnet" } });
    expect(res.status).toBe(503);
  });

  it("settled with generic \"XRPL\" label → 200 (SDK default for omitted numeral)", async () => {
    // SDK≥1.7.2 accepts bare "XRPL" and its 409-recovery defaults to it when
    // the facilitator omits network — the signature is bound to the
    // challenge's declared network, so the generic label is fine.
    const { fn } = mockFetch({
      "/facilitator/settle": () =>
        new Response(JSON.stringify({ success: true, txHash: "TXG", network: "XRPL", callId: "c-g" }), { status: 200 }),
    });
    const res = await app({
      apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn, expectedNetwork: "xrpl:1",
    }).request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig-generic-xrpl" } });
    expect(res.status).toBe(200);
  });

  it("stalled response body → timeout still fires → 503 (review H1)", async () => {
    // fetch resolves on headers but the body stream never produces a byte —
    // the fail-closed budget must cover the body read, not just connect.
    const { fn } = mockFetch({
      "/facilitator/challenge": () =>
        new Response(new ReadableStream({ start() { /* never emits */ } }), { status: 402 }),
    });
    const res = await app({
      apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn, timeoutMs: 50,
    }).request("/api/sluzen-pilot");
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("sluzen_unavailable");
  });
});
