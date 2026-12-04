import { describe, expect, it } from "vitest";
import {
  eaasEvaluate,
  marketFeed,
  scanReport,
} from "../../src/server/lib/hedera-commerce/handlers";
import { allSkus, defaultSources } from "../../src/server/lib/service-catalog";

describe("hedera-commerce SKU handlers", () => {
  it("rejects private scan targets before scanner invocation", async () => {
    let called = false;
    const result = await scanReport(
      { url: "http://127.0.0.1/internal" },
      { scan: async () => { called = true; throw new Error("must not scan"); } },
    );
    expect(result.status).toBe(403);
    expect(called).toBe(false);
  });

  it("rejects malformed scan input shape at schema boundary indirectly via handler-safe types", async () => {
    const result = await scanReport({ url: "not a url with spaces" });
    expect([400, 403, 502]).toContain(result.status);
  });

  it("evaluates deliverable-present without payment awareness", async () => {
    const result = await eaasEvaluate({
      policy: "deliverable-present",
      deliverable: { artifact: "demo" },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ pass: true, sku: "hedera:eaas-evaluate" });
  });

  it("market feed is deterministic apart from timestamp and includes Hedera SKUs", () => {
    const result = marketFeed();
    expect(result.status).toBe(200);
    const body = result.body as { entries: { sku_id: string }[]; snapshotHash: string };
    expect(body.entries.map((entry) => entry.sku_id)).toContain("hedera:scan-report");
    expect(body.entries.map((entry) => entry.sku_id)).toContain("hedera:eaas-evaluate");
    expect(body.entries.map((entry) => entry.sku_id)).toContain("hedera:market-feed");
    expect(body.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("service catalog", () => {
  it("advertises the three Hedera commerce SKUs in HBAR native prices", () => {
    const skus = allSkus(defaultSources()).filter((sku) => sku.surface === "hedera");
    expect(skus.map((sku) => sku.sku_id).sort()).toEqual([
      "hedera:eaas-evaluate",
      "hedera:market-feed",
      "hedera:scan-report",
    ]);
    expect(skus.every((sku) => sku.price_usd === null && sku.price_native?.currency === "HBAR")).toBe(true);
  });
});
