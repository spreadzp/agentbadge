import { Hono } from "hono";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { describe, expect, it } from "vitest";
import { createHederaX402 } from "@agentbadge/x402-hedera";
import { wireHederaCommerce } from "../../src/server/wiring/hedera-commerce";
import type { HederaCommerceEnvConfig } from "../../src/config/env/hedera-commerce-types";

const cfg: HederaCommerceEnvConfig = {
  enabled: true,
  network: "hedera:testnet",
  facilitatorUrl: "https://api.testnet.blocky402.com",
  payTo: "0.0.5266613",
  asset: "0.0.0",
  priceAtomic: "100000",
};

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
    async settle() {
      return {
        success: true,
        transaction: "0.0.7162784@1234567890.000000000",
        network: "hedera:testnet",
      };
    },
  };
}

async function rig() {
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
  const wired = await wireHederaCommerce(app, { config: cfg, x402 });
  return { app, wired };
}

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
});
