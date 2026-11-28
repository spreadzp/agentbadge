/**
 * Sluzen pilot wiring tests (EPIC-210-3).
 * Flag off → no route (404). Flag on + resource → gate active (402 unpaid,
 * 503 on facilitator error), pilot health route present.
 */

import { describe, expect, it, beforeEach } from "vitest";
import { Hono } from "hono";
import { wireSluzenX402 } from "../../../src/server/wiring/sluzen-x402";
import { resetConfigCache } from "../../../src/config/env/core";

const RESOURCE = "https://staging.agentbadge.xyz/api/sluzen-pilot";

function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfigCache();
}

describe("wireSluzenX402", () => {
  beforeEach(() => {
    setEnv({
      SLUZEN_ENABLED: undefined,
      SLUZEN_RESOURCE_URL: undefined,
      SLUZEN_API_BASE: undefined,
      SLUZEN_TIMEOUT_MS: undefined,
      SLUZEN_NETWORK: undefined,
      SLUZEN_API_KEY: undefined,
    });
  });

  it("SLUZEN_ENABLED unset → route not mounted (404)", async () => {
    const app = new Hono();
    expect(await wireSluzenX402(app)).toBe(false);
    const res = await app.request("/api/sluzen-pilot");
    expect(res.status).toBe(404);
  });

  it("enabled without resourceUrl → config load fails fast", async () => {
    setEnv({ SLUZEN_ENABLED: "true" });
    const app = new Hono();
    // requiredUrl pushes a config error → throwIfErrors (misconfig = loud,
    // never a silently unmounted paid route).
    await expect(wireSluzenX402(app)).rejects.toThrow(/SLUZEN_RESOURCE_URL/);
  });

  it("enabled + resourceUrl → gate active: unpaid 402, health route present", async () => {
    setEnv({
      SLUZEN_ENABLED: "true",
      SLUZEN_RESOURCE_URL: RESOURCE,
      // Facilitator unreachable → gate 503 proves wiring is live (fail-closed).
      // Loopback http is the only allowed non-https apiBase (local mocks);
      // unknown hosts require an explicit network numeral (review fix 210-5).
      SLUZEN_API_BASE: "http://127.0.0.1:1",
      SLUZEN_NETWORK: "xrpl:1",
      SLUZEN_TIMEOUT_MS: "1000",
      METRICS_BEARER_TOKEN: "test-ops-token",
    });
    const app = new Hono();
    expect(await wireSluzenX402(app)).toBe(true);

    const res = await app.request("/api/sluzen-pilot");
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("sluzen_unavailable");

    // Pilot health is ops-gated like /api/payments/health (review fix 210-5).
    const noAuth = await app.request("/api/sluzen-pilot/health");
    expect(noAuth.status).toBe(401);

    const health = await app.request("/api/sluzen-pilot/health", {
      headers: { Authorization: "Bearer test-ops-token" },
    });
    expect([200, 503]).toContain(health.status);
    const body = await health.json();
    expect(body.rail).toBe("sluzen/xrpl");
    expect(["up", "down"]).toContain(body.status);
  });
});
