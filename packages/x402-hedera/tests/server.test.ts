import type { FacilitatorClient } from "@x402/core/server";
import { describe, expect, it } from "vitest";
import {
  assertFacilitatorSupportsHedera,
  createHederaX402,
  X402HederaConfigError,
} from "../src/index.js";

function mockFacilitator(network = "hedera:testnet"): FacilitatorClient {
  return {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network, extra: { feePayer: "0.0.7162784" } }],
        extensions: ["bazaar"],
        signers: { "hedera:*": ["0.0.7162784"] },
      };
    },
    async verify() {
      return { isValid: true };
    },
    async settle() {
      return { success: true, transaction: "0.0.7162784@1234567890.000000000", network };
    },
  };
}

describe("facilitator support validation", () => {
  it("accepts x402 v2 exact hedera:testnet support", async () => {
    const kind = await assertFacilitatorSupportsHedera(mockFacilitator(), "hedera:testnet");
    expect(kind.extra?.feePayer).toBe("0.0.7162784");
  });

  it("throws at init when exact hedera support is absent", async () => {
    await expect(assertFacilitatorSupportsHedera(mockFacilitator("eip155:80002"), "hedera:testnet"))
      .rejects.toThrow(X402HederaConfigError);
  });
});

describe("createHederaX402", () => {
  it("creates resource server and middleware factory without internal AgentBadge imports", async () => {
    const x402 = await createHederaX402(
      { network: "hedera:testnet", payTo: "0.0.5266613", asset: "0.0.0" },
      { facilitatorClient: mockFacilitator() },
    );

    expect(x402.config.payTo).toBe("0.0.5266613");
    expect(x402.resourceServer.hasRegisteredScheme("hedera:testnet", "exact")).toBe(true);
    expect(typeof x402.middleware).toBe("function");
  });
});
