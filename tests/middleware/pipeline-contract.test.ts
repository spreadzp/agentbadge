/**
 * Contract tests for cross-cutting middleware invariants.
 *
 * RETRO Wave-2 optional item (docs/REVIEW/RETRO/04-adoption). Unlike
 * per-middleware unit tests, these assert invariants that must hold for
 * EVERY response passing through the global request pipeline:
 *
 * 1. Registration order is semantic — pipeline wiring sequence is fixed.
 * 2. Security headers are universal — present on success, error and 404.
 * 3. X-Request-Id correlation is universal.
 * 4. Route-specific CSP is a contract, not overridden by global defaults.
 * 5. errorHints envelope — JSON 401/402/403 gain recovery hints without
 *    losing original fields; non-JSON bodies are untouched.
 * 6. /api/* carries X-Robots-Tag noindex; non-API routes do not.
 */
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { wireRequestPipeline } from "../../src/server/wiring/request-pipeline";

const JSON_GET = { headers: { Accept: "application/json" } };

function pipelineApp() {
  const app = new Hono();
  wireRequestPipeline(app);
  app.get("/ok", (c) => c.json({ ok: true }));
  app.get("/api/ok", (c) => c.json({ ok: true }));
  app.get("/unauthorized", (c) => c.json({ error: "unauthorized" }, 401));
  app.get("/payment-required", (c) =>
    c.json({ error: "payment_required", accepts: [{ scheme: "x402" }] }, 402),
  );
  app.get("/own-hint", (c) =>
    c.json({ error: "unauthorized", how_to_fix: "route-specific guidance" }, 401),
  );
  app.get("/html-401", (c) => c.html("<h1>nope</h1>", 401));
  app.get("/custom-csp", (c) => {
    c.header("Content-Security-Policy", "sandbox");
    return c.json({ ok: true });
  });
  app.get("/fail", () => {
    throw new Error("boom");
  });
  app.onError((err, c) => c.json({ error: "internal" }, 500));
  return app;
}

describe("pipeline contract: registration order is semantic", () => {
  it("wires middleware in the documented fixed order", () => {
    const registrations: Array<{ path: string | null }> = [];
    const fakeApp = {
      use: (...args: unknown[]) => {
        const path = typeof args[0] === "string" ? (args[0] as string) : null;
        registrations.push({ path });
        return fakeApp;
      },
    };
    wireRequestPipeline(fakeApp as unknown as Hono);

    // First 8 registrations are global (pathless) middleware in fixed order:
    // requestLogger → trafficLog → cors → securityHeaders →
    // contentNegotiation → markdownNegotiation → errorHints → cacheHeaders.
    const globalCount = 8;
    expect(registrations.length).toBeGreaterThan(globalCount);
    for (let i = 0; i < globalCount; i++) {
      expect(registrations[i].path).toBeNull();
    }
    // Then the /api/* noindex registration…
    expect(registrations[globalCount].path).toBe("/api/*");
    // …then weak ETag surfaces in the documented order.
    const etagPaths = registrations
      .slice(globalCount + 1)
      .map((r) => r.path);
    expect(etagPaths).toEqual([
      "/robots.txt",
      "/llms.txt",
      "/llms-full.txt",
      "/heartbeat.md",
      "/sitemap.xml",
      "/ai-sitemap.xml",
      "/faq",
      "/skill.md",
      "/.well-known/*",
    ]);
  });
});

describe("pipeline contract: universal security headers", () => {
  const SECURITY_HEADERS = [
    "x-content-type-options",
    "strict-transport-security",
    "content-security-policy",
    "x-frame-options",
    "referrer-policy",
    "permissions-policy",
  ];

  it.each(["/ok", "/api/ok", "/unauthorized", "/fail", "/no-such-route"])(
    "%s carries the full security header set",
    async (path) => {
      const res = await pipelineApp().request(path, JSON_GET);
      for (const header of SECURITY_HEADERS) {
        expect(res.headers.get(header), `${header} missing on ${path}`).toBeTruthy();
      }
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    },
  );

  it("route-specific CSP is a contract and survives the global default", async () => {
    const res = await pipelineApp().request("/custom-csp", JSON_GET);
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });
});

describe("pipeline contract: X-Request-Id correlation is universal", () => {
  it.each(["/ok", "/fail", "/no-such-route"])(
    "%s response carries X-Request-Id",
    async (path) => {
      const res = await pipelineApp().request(path, JSON_GET);
      const id = res.headers.get("x-request-id");
      expect(id).toBeTruthy();
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
    },
  );
});

describe("pipeline contract: errorHints envelope", () => {
  it("JSON 401 gains how_to_fix + register while original fields survive", async () => {
    const res = await pipelineApp().request("/unauthorized", JSON_GET);
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("unauthorized");
    expect(body.how_to_fix).toBeTypeOf("string");
    expect(body.register).toBe("/api/v1/agents/register");
  });

  it("JSON 402 gains payment metadata without losing accepts[]", async () => {
    const res = await pipelineApp().request("/payment-required", JSON_GET);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.accepts).toEqual([{ scheme: "x402" }]);
    expect((body.payment as Record<string, unknown>).protocol).toBe("x402");
  });

  it("route-set how_to_fix is not overridden", async () => {
    const res = await pipelineApp().request("/own-hint", JSON_GET);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.how_to_fix).toBe("route-specific guidance");
  });

  it("HTML error bodies are untouched", async () => {
    const res = await pipelineApp().request("/html-401", {
      headers: { Accept: "text/html" },
    });
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).toBe("<h1>nope</h1>");
  });
});

describe("pipeline contract: /api/* noindex", () => {
  it("/api/* responses carry X-Robots-Tag noindex", async () => {
    const res = await pipelineApp().request("/api/ok", JSON_GET);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("non-API routes do not carry X-Robots-Tag", async () => {
    const res = await pipelineApp().request("/ok", JSON_GET);
    expect(res.headers.get("x-robots-tag")).toBeNull();
  });
});
