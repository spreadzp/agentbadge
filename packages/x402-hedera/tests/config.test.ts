import { describe, expect, it } from "vitest";
import {
  DEFAULT_BLOCKY402_TESTNET_URL,
  normalizeHederaX402Config,
  X402HederaConfigError,
} from "../src/index.js";

describe("normalizeHederaX402Config", () => {
  it("applies Blocky402 testnet and HBAR defaults", () => {
    const config = normalizeHederaX402Config({
      network: "hedera:testnet",
      payTo: "0.0.5266613",
    });

    expect(config.facilitatorUrl).toBe(DEFAULT_BLOCKY402_TESTNET_URL);
    expect(config.asset).toBe("0.0.0");
  });

  it("rejects missing or malformed payTo at init", () => {
    expect(() => normalizeHederaX402Config({
      network: "hedera:testnet",
      payTo: "not-an-account",
    })).toThrow(X402HederaConfigError);
  });

  it("rejects credential-bearing facilitator URLs", () => {
    expect(() => normalizeHederaX402Config({
      network: "hedera:testnet",
      payTo: "0.0.5266613",
      facilitatorUrl: "https://user:secret@example.com",
    })).toThrow(/must not embed credentials/);
  });

  it("requires explicit facilitator for mainnet", () => {
    expect(() => normalizeHederaX402Config({
      network: "hedera:mainnet",
      payTo: "0.0.5266613",
    })).toThrow(/facilitatorUrl is required/);
  });
});
