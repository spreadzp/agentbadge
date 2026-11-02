/**
 * Sluzen facilitator gate — unit tests on injected fetchFn (EPIC-210-2).
 * Mocks reproduce the real @sluzen/sdk endpoint contract:
 *   POST /facilitator/challenge → 402 + PAYMENT-REQUIRED header
 *   POST /facilitator/settle    → 200 {txHash, network, callId} | 409 | 402 | 5xx
 */

import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createSluzenGate } from "../../../src/server/lib/sluzen/facilitator-gate";

const API_BASE = "https://api.sluzen.network";
const RESOURCE = "https://staging.agentbadge.xyz/api/sluzen-pilot";
const PAYMENT_REQUIRED = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "xrpl:0",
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
    new Response(JSON.stringify({ success: true, txHash: "TXHASH123", network: "xrpl:0", callId: "call-1" }), { status: 200 });
}

describe("sluzen facilitator gate", () => {
  it("402 without signature: PAYMENT-REQUIRED header + xrpl:0 accepts", async () => {
    const { fn, calls } = mockFetch({ "/facilitator/challenge": challengeOk() });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot");
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBe(PAYMENT_REQUIRED);
    const decoded = JSON.parse(atob(PAYMENT_REQUIRED));
    expect(decoded.accepts[0].network).toBe("xrpl:0");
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
    }).request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig" } });
    expect(res.status).toBe(200);
    expect(order).toEqual(["handler", "settle"]);
    expect(await res.json()).toEqual(okHandler());
    const pr = JSON.parse(atob(res.headers.get("PAYMENT-RESPONSE")!));
    expect(pr).toMatchObject({ txHash: "TXHASH123", network: "xrpl:0", callId: "call-1" });
    expect(calls[0].body).toMatchObject({ resource: RESOURCE, paymentSignature: "sig" });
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
    }).request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig" } });
    expect(res.status).toBe(503);
    expect(calls.filter((c) => c.url.endsWith("/facilitator/settle"))).toHaveLength(0);
  });

  it("409 replay → 409 payment_already_settled", async () => {
    const { fn } = mockFetch({
      "/facilitator/settle": () =>
        new Response(JSON.stringify({ reason: "payment_already_settled" }), { status: 409 }),
    });
    const res = await app({ apiBase: API_BASE, resource: RESOURCE, handler: okHandler, fetchFn: fn })
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig" } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("payment_already_settled");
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
      .request("/api/sluzen-pilot", { headers: { "PAYMENT-SIGNATURE": "sig" } });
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
});
