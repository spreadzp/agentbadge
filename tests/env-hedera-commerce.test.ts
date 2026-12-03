import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadHederaCommerce } from "../src/config/env/hedera-commerce";

describe("loadHederaCommerce", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("HEDERA_X402_") || key === "X402_HEDERA_ENABLED") {
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("is disabled by default with HBAR testnet defaults and no config error", () => {
    const cfg = loadHederaCommerce();
    expect(cfg.enabled).toBe(false);
    expect(cfg.network).toBe("hedera:testnet");
    expect(cfg.asset).toBe("0.0.0");
    expect(cfg.priceAtomic).toBe("100000");
    expect(cfg.configError).toBeUndefined();
  });

  it("loads valid enabled config without throwing server-wide", () => {
    process.env.X402_HEDERA_ENABLED = "true";
    process.env.HEDERA_X402_PAYTO = "0.0.5266613";

    const cfg = loadHederaCommerce();
    expect(cfg.enabled).toBe(true);
    expect(cfg.payTo).toBe("0.0.5266613");
    expect(cfg.configError).toBeUndefined();
  });

  it("reports missing payTo as feature-local configError", () => {
    process.env.X402_HEDERA_ENABLED = "true";
    const cfg = loadHederaCommerce();
    expect(cfg.configError).toMatch(/HEDERA_X402_PAYTO/);
  });

  it("rejects non-atomic price as feature-local configError", () => {
    process.env.HEDERA_X402_PRICE_ATOMIC = "0.001";
    expect(loadHederaCommerce().configError).toMatch(/PRICE_ATOMIC/);
  });
});
