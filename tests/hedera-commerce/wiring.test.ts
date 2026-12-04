import { Hono } from "hono";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHederaX402 } from "@agentbadge/x402-hedera";
import { wireHederaCommerce, type HederaCommerceWiringDeps } from "../../src/server/wiring/hedera-commerce";
import type { HederaCommerceEnvConfig } from "../../src/config/env/hedera-commerce-types";
import { MemoryUsageStore } from "../../src/server/lib/hedera-commerce/usage-store";
import { resetSettlementCorrelationForTests } from "../../src/server/lib/hedera-commerce/usage-correlation";

vi.mock("../../src/server/lib/hedera-commerce/handlers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/hedera-commerce/handlers")>();
  return {
    ...actual,
    scanReport: async (input: { bundles?: string[] }) => {
      if (input.bundles?.includes("not-a-bundle")) {
        return { status: 400, body: { error: "unknown_bundles" } };
      }
      return {
        status: 200,
        body: {
          sku: "hedera:scan-report",
          report: { score: 80 },
          rulesEvaluated: 32,
          verdict: { score: 80, grade: "B" },
          evidence: { reportHash: "0".repeat(64), assertions: 32, totalRules: 40 },
        },
      };
    },
  };
});

const cfg: HederaCommerceEnvConfig = {
  enabled: true,
  network: "hedera:testnet",
  facilitatorUrl: "https://api.testnet.blocky402.com",
  payTo: "0.0.5266613",
  asset: "0.0.0",
  priceAtomic: "100000",
};

const PAYER = "0.0.9735035";
const SETTLE_TX = "0.0.7162784@1234567890.000000000";

function mockFacilitator(): FacilitatorClient {
  return {
    async getSupported() {
      return {
        kinds: [{
          x402Version: 2,
          scheme: "exact",
          network: "hedera:testnet",
          extra: { feePayer: "0.0.7162784" },
        }],
        extensions: [],
        signers: { "hedera:*": ["0.0.7162784"] },
      };
    },
    async verify() {
      return { isValid: true };
    },
    async settle(_paymentPayload, paymentRequirements) {
      return {
        success: true,
        transaction: SETTLE_TX,
        network: "hedera:testnet",
        payer: PAYER,
        amount: paymentRequirements.amount,
      };
    },
  };
}

async function rig(deps: Omit<HederaCommerceWiringDeps, "config" | "x402"> = {}) {
  const x402 = await createHederaX402(
    {
      network: cfg.network,
      facilitatorUrl: cfg.facilitatorUrl,
      asset: cfg.asset,
      payTo: cfg.payTo!,
    },
    { facilitatorClient: mockFacilitator() },
  );
  const app = new Hono();
  const wired = await wireHederaCommerce(app, { config: cfg, x402, ...deps });
  return { app, wired };
}

function scanRequest(body: unknown, paymentHeader?: string) {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(paymentHeader ? { "payment-signature": paymentHeader } : {}),
    },
    body: JSON.stringify(body),
  } as const;
}

function paymentHeaderFor(required: ReturnType<typeof decodePaymentRequiredHeader>): string {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: required.accepts[0]!,
    payload: { transaction: "partially-signed-test-transaction", payer: PAYER },
  });
}

beforeEach(() => {
  resetSettlementCorrelationForTests();
});

describe("wireHederaCommerce", () => {
  it("mounts ping-paid and returns x402 v2 HBAR requirements when unpaid", async () => {
    const { app, wired } = await rig();
    expect(wired).toBe(true);

    const res = await app.request("http://x/api/v1/hedera-commerce/ping-paid");
    expect(res.status).toBe(402);
    const header = res.headers.get("PAYMENT-REQUIRED");
    expect(header).toBeTruthy();
    const required = decodePaymentRequiredHeader(header!);
    expect(required.x402Version).toBe(2);
    expect(required.accepts[0]).toMatchObject({
      scheme: "exact",
      network: "hedera:testnet",
      asset: "0.0.0",
      amount: "100000",
      payTo: "0.0.5266613",
    });
    expect(required.accepts[0]!.extra?.feePayer).toBe("0.0.7162784");
  });

  it("does not mount when feature is disabled", async () => {
    const app = new Hono();
    const wired = await wireHederaCommerce(app, {
      config: { ...cfg, enabled: false },
    });
    expect(wired).toBe(false);
    const res = await app.request("http://x/api/v1/hedera-commerce/ping-paid");
    expect(res.status).toBe(404);
  });

  it("keeps namespace offline on feature-local config error", async () => {
    const app = new Hono();
    const wired = await wireHederaCommerce(app, {
      config: { ...cfg, configError: "bad config" },
    });
    expect(wired).toBe(false);
    const res = await app.request("http://x/api/v1/hedera-commerce/ping-paid");
    expect(res.status).toBe(404);
  });

  it("scan-report payment requirements change price with requested scan volume", async () => {
    const { app } = await rig();

    const fullScanRes = await app.request(
      "http://x/api/v1/hedera-commerce/scan-report",
      scanRequest({ url: "example.com" }),
    );
    expect(fullScanRes.status).toBe(402);
    const fullScanRequired = decodePaymentRequiredHeader(fullScanRes.headers.get("PAYMENT-REQUIRED")!);

    const oneBundleRes = await app.request(
      "http://x/api/v1/hedera-commerce/scan-report",
      scanRequest({ url: "example.com", bundles: ["discovery-crawling"] }),
    );
    expect(oneBundleRes.status).toBe(402);
    const oneBundleRequired = decodePaymentRequiredHeader(oneBundleRes.headers.get("PAYMENT-REQUIRED")!);

    const twoBundlesRes = await app.request(
      "http://x/api/v1/hedera-commerce/scan-report",
      scanRequest({ url: "example.com", bundles: ["discovery-crawling", "page-meta-seo"] }),
    );
    expect(twoBundlesRes.status).toBe(402);
    const twoBundlesRequired = decodePaymentRequiredHeader(twoBundlesRes.headers.get("PAYMENT-REQUIRED")!);

    expect(fullScanRequired.accepts[0]!.amount).toBe("900000");
    expect(oneBundleRequired.accepts[0]!.amount).toBe("300000");
    expect(twoBundlesRequired.accepts[0]!.amount).toBe("500000");
    expect(oneBundleRequired.accepts[0]!.amount).not.toBe(twoBundlesRequired.accepts[0]!.amount);
    expect(oneBundleRequired.accepts[0]!.extra?.paymentFlow).toBe("upfront");
  });

  it("free scan-report quote matches the amount in payment requirements", async () => {
    const { app } = await rig();
    const input = { url: "example.com", bundles: ["discovery-crawling"] };

    const quoteRes = await app.request(
      "http://x/api/v1/hedera-commerce/scan-report/quote",
      scanRequest(input),
    );
    expect(quoteRes.status).toBe(200);
    const quote = await quoteRes.json() as { estimatedUnits: number; priceAtomic: string };
    expect(quote).toMatchObject({ estimatedUnits: 40, priceAtomic: "300000" });

    const unpaid = await app.request("http://x/api/v1/hedera-commerce/scan-report", scanRequest(input));
    const required = decodePaymentRequiredHeader(unpaid.headers.get("PAYMENT-REQUIRED")!);
    expect(required.accepts[0]!.amount).toBe(quote.priceAtomic);
  });

  it("upfront-settled scan success records actual units and estimate discrepancy", async () => {
    const usageStore = new MemoryUsageStore();
    const { app } = await rig({ usageStore });
    const input = { url: "example.com", bundles: ["discovery-crawling"] };

    const unpaid = await app.request("http://x/api/v1/hedera-commerce/scan-report", scanRequest(input));
    const required = decodePaymentRequiredHeader(unpaid.headers.get("PAYMENT-REQUIRED")!);
    const paid = await app.request(
      "http://x/api/v1/hedera-commerce/scan-report",
      scanRequest(input, paymentHeaderFor(required)),
    );

    expect(paid.status).toBe(200);
    const record = await usageStore.get(SETTLE_TX);
    expect(record).toMatchObject({
      evidenceRef: SETTLE_TX,
      skuId: "hedera:scan-report",
      payer: PAYER,
      paidAmountAtomic: "300000",
      estimatedUnits: 40,
      actualUnits: 32,
      opCompleted: true,
      discrepancy: { kind: "over_estimate", delta: 8 },
    });
  });

  it("upfront-settled scan failure records opCompleted=false usage and exposes it", async () => {
    const usageStore = new MemoryUsageStore();
    const { app } = await rig({ usageStore });
    const input = { url: "example.com", bundles: ["not-a-bundle"] };

    const unpaid = await app.request("http://x/api/v1/hedera-commerce/scan-report", scanRequest(input));
    expect(unpaid.status).toBe(402);
    const required = decodePaymentRequiredHeader(unpaid.headers.get("PAYMENT-REQUIRED")!);
    expect(required.accepts[0]!.amount).toBe("300000");

    const paid = await app.request(
      "http://x/api/v1/hedera-commerce/scan-report",
      scanRequest(input, paymentHeaderFor(required)),
    );
    expect(paid.status).toBe(400);
    const paidBody = await paid.json() as { error?: string };
    // unknown_bundles (not invalid_input) also proves the dynamic-price body
    // read did not consume the body before the application handler read it.
    expect(paidBody.error).toBe("unknown_bundles");

    const record = await usageStore.get(SETTLE_TX);
    expect(record).toMatchObject({
      evidenceRef: SETTLE_TX,
      skuId: "hedera:scan-report",
      payer: PAYER,
      paidAmountAtomic: "300000",
      estimatedUnits: 40,
      actualUnits: null,
      opCompleted: false,
      discrepancy: { kind: "op_failed", delta: null },
    });

    const usageRes = await app.request(
      `http://x/api/v1/hedera-commerce/usage/${encodeURIComponent(SETTLE_TX)}`,
    );
    expect(usageRes.status).toBe(200);
    expect(await usageRes.json()).toMatchObject({
      evidenceRef: SETTLE_TX,
      opCompleted: false,
      discrepancy: { kind: "op_failed", delta: null },
    });
  });
});
