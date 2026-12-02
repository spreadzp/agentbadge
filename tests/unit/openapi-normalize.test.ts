import { describe, expect, it } from "vitest";
import { normalizePublicSpec } from "../../src/server/lib/openapi-normalize";

type TestOperation = {
  hide?: boolean;
  tags?: string[];
  responses?: Record<string, { description?: string }>;
};

type TestSpec = {
  paths: Record<string, Record<string, TestOperation>>;
  tags: Array<{ name: string; description?: string }>;
  x_pricing?: unknown;
  x_rate_limit?: unknown;
  "x-pricing"?: unknown;
};

describe("normalizePublicSpec", () => {
  it("removes nonstandard root extensions and hide flags", () => {
    const spec = normalizePublicSpec({
      x_pricing: { price_per_call: "0.01" },
      x_rate_limit: { requests_per_minute: "60" },
      "x-pricing": { price_per_call: "0.01" },
      paths: {
        "/.well-known/api-catalog": {
          get: { hide: false, tags: ["Discovery"], responses: { "200": { description: "ok" } } },
        },
      },
      tags: [{ name: "Discovery", description: "Discovery operations" }],
    }) as unknown as TestSpec;

    expect(spec.x_pricing).toBeUndefined();
    expect(spec.x_rate_limit).toBeUndefined();
    expect(spec["x-pricing"]).toBeTruthy();
    const op = spec.paths["/.well-known/api-catalog"].get;
    expect(op.hide).toBeUndefined();
  });

  it("fills empty responses and infers tags for public operations", () => {
    const spec = normalizePublicSpec({
      paths: {
        "/api/wallets/{address}": {
          get: { summary: "Get wallet", responses: {} },
        },
        "/api/eaas/verdicts": {
          post: { summary: "Create verdict", responses: {} },
        },
      },
      tags: [],
    }) as unknown as TestSpec;

    const wallet = spec.paths["/api/wallets/{address}"].get;
    const eaas = spec.paths["/api/eaas/verdicts"].post;
    expect(wallet.tags).toEqual(["Agent Wallet"]);
    expect(wallet.responses?.["200"].description).toContain("Get wallet");
    expect(eaas.tags).toEqual(["Evaluator-as-a-Service"]);
    expect(spec.tags.map((t: { name: string }) => t.name)).toEqual([
      "Agent Wallet",
      "Evaluator-as-a-Service",
    ]);
  });

  it("rewrites duplicate legacy tags", () => {
    const spec = normalizePublicSpec({
      paths: {
        "/api/pay/x": {
          get: { tags: ["Payment"], responses: { "200": { description: "ok" } } },
        },
      },
      tags: [{ name: "Payment", description: "Payment operations" }],
    }) as unknown as TestSpec;

    expect(spec.paths["/api/pay/x"].get.tags).toEqual(["Payments"]);
    expect(spec.tags).toEqual([{ name: "Payments", description: "Payment operations" }]);
  });
});
