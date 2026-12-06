import { PrivateKey } from "@x402/hedera";
import { describe, expect, it } from "vitest";
import {
  createHederaPayerClient,
  X402HederaConfigError,
} from "../src/index.js";

function paymentRequired(amount: string) {
  return {
    x402Version: 2,
    resource: { url: "https://example.com/paid" },
    accepts: [{
      scheme: "exact",
      network: "hedera:testnet" as const,
      asset: "0.0.0",
      amount,
      payTo: "0.0.5266613",
      maxTimeoutSeconds: 60,
      extra: { feePayer: "0.0.7162784" },
    }],
  };
}

function payerConfig() {
  return {
    accountId: "0.0.9735035",
    privateKey: PrivateKey.generateECDSA(),
    network: "hedera:testnet" as const,
  };
}

describe("createHederaPayerClient", () => {
  it("creates exact hedera payment payload with base64 transaction bytes", async () => {
    const client = createHederaPayerClient(payerConfig());
    const payload = await client.createPaymentPayload(paymentRequired("1000"));

    expect(payload.accepted.asset).toBe("0.0.0");
    expect(typeof payload.payload.transaction).toBe("string");
    expect(Buffer.from(String(payload.payload.transaction), "base64").length).toBeGreaterThan(20);
  });

  it("rejects malformed payer account ids before key use", () => {
    expect(() => createHederaPayerClient({
      ...payerConfig(),
      accountId: "bad-account",
    })).toThrow(X402HederaConfigError);
  });

  it("enforces per-payment HBAR cap through spendControls", async () => {
    const client = createHederaPayerClient({
      ...payerConfig(),
      maxAmountPerPaymentAtomic: "999",
    });

    await expect(client.createPaymentPayload(paymentRequired("1000")))
      .rejects.toThrow(/spendControls/);
  });

  it("enforces conservative session cap across attempted payments", async () => {
    const client = createHederaPayerClient({
      ...payerConfig(),
      maxAmountPerPaymentAtomic: "1000",
      maxSessionAmountAtomic: "1500",
    });

    await client.createPaymentPayload(paymentRequired("1000"));
    await expect(client.createPaymentPayload(paymentRequired("1000")))
      .rejects.toThrow(/hedera_session_cap_exceeded|abort/);
  });
});
