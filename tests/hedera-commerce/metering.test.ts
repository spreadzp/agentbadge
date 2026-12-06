import { describe, expect, it } from "vitest";
import {
  buildUsageRecord,
  priceForUnits,
  quoteForScan,
  unitsForPrice,
} from "../../src/server/lib/hedera-commerce/metering";

describe("hedera scan metering", () => {
  it("quote derives price from estimated rules volume", () => {
    expect(quoteForScan({})).toMatchObject({
      skuId: "hedera:scan-report",
      estimatedUnits: 160,
      priceAtomic: "900000",
      unit: "rulesEvaluated",
    });
    expect(quoteForScan({ bundles: ["discovery-crawling"] })).toMatchObject({
      estimatedUnits: 40,
      priceAtomic: "300000",
    });
    expect(quoteForScan({ bundles: ["discovery-crawling", "page-meta-seo"] })).toMatchObject({
      estimatedUnits: 80,
      priceAtomic: "500000",
    });
  });

  it("price/units roundtrip preserves the estimate that entered payment requirements", () => {
    for (const units of [1, 40, 80, 160, 220]) {
      expect(unitsForPrice(priceForUnits(units))).toBe(units);
    }
  });

  it("buildUsageRecord exposes over-estimate without charging more", () => {
    const record = buildUsageRecord({
      evidenceRef: "tx",
      skuId: "hedera:scan-report",
      payer: "0.0.1",
      paidAmountAtomic: "500000",
      estimatedUnits: 80,
      actualUnits: 52,
      opCompleted: true,
      nowMs: 1,
    });
    expect(record.discrepancy).toEqual({ kind: "over_estimate", delta: 28 });
  });

  it("buildUsageRecord exposes under-estimate without an extra charge", () => {
    const record = buildUsageRecord({
      evidenceRef: "tx",
      skuId: "hedera:scan-report",
      payer: "0.0.1",
      paidAmountAtomic: "300000",
      estimatedUnits: 40,
      actualUnits: 61,
      opCompleted: true,
      nowMs: 1,
    });
    expect(record.discrepancy).toEqual({ kind: "under_estimate", delta: 21 });
  });

  it("buildUsageRecord separates paid settlement from failed operation", () => {
    const record = buildUsageRecord({
      evidenceRef: "tx",
      skuId: "hedera:scan-report",
      payer: "0.0.1",
      paidAmountAtomic: "300000",
      estimatedUnits: 40,
      actualUnits: null,
      opCompleted: false,
      nowMs: 1,
    });
    expect(record.opCompleted).toBe(false);
    expect(record.discrepancy).toEqual({ kind: "op_failed", delta: null });
  });
});
