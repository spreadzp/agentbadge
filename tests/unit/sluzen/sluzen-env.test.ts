/**
 * loadSluzen env validation tests (EPIC-210-5, review M3/M6).
 * Direct calls to the loader — errors[] must collect every violation.
 */

import { describe, expect, it, beforeEach } from "vitest";
import { loadSluzen } from "../../../src/config/env/sluzen";

const RESOURCE = "https://agentbadge.xyz/api/sluzen-pilot";

function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function load(vars: Record<string, string | undefined>) {
  setEnv({
    SLUZEN_ENABLED: "true",
    SLUZEN_RESOURCE_URL: RESOURCE,
    SLUZEN_API_BASE: undefined,
    SLUZEN_TIMEOUT_MS: undefined,
    SLUZEN_NETWORK: undefined,
    SLUZEN_API_KEY: undefined,
    ...vars,
  });
  const errors: string[] = [];
  const cfg = loadSluzen(errors);
  return { errors, cfg };
}

describe("loadSluzen", () => {
  beforeEach(() => {
    setEnv({
      SLUZEN_ENABLED: undefined,
      SLUZEN_RESOURCE_URL: undefined,
      SLUZEN_API_BASE: undefined,
      SLUZEN_TIMEOUT_MS: undefined,
      SLUZEN_NETWORK: undefined,
    });
  });

  it("disabled → undefined, no errors", () => {
    setEnv({ SLUZEN_ENABLED: "false" });
    const errors: string[] = [];
    expect(loadSluzen(errors)).toBeUndefined();
    expect(errors).toHaveLength(0);
  });

  it("defaults: prod apiBase → xrpl:0, timeout 8000", () => {
    const { errors, cfg } = load({});
    expect(errors).toHaveLength(0);
    expect(cfg?.apiBase).toBe("https://api.sluzen.network");
    expect(cfg?.network).toBe("xrpl:0");
    expect(cfg?.timeoutMs).toBe(8000);
  });

  it("testnet host → xrpl:1 derived", () => {
    const { errors, cfg } = load({ SLUZEN_API_BASE: "https://api-testnet.sluzen.network" });
    expect(errors).toHaveLength(0);
    expect(cfg?.network).toBe("xrpl:1");
  });

  it.each([
    "http://api.sluzen.network",
    "http://sluzen-mock:8080",
    "ftp://api.sluzen.network",
  ])("non-https non-loopback apiBase %s → error", (apiBase) => {
    const { errors } = load({ SLUZEN_API_BASE: apiBase, SLUZEN_NETWORK: "xrpl:1" });
    expect(errors.some((e) => e.includes("SLUZEN_API_BASE"))).toBe(true);
  });

  it("userinfo in apiBase → error", () => {
    const { errors } = load({ SLUZEN_API_BASE: "https://u:p@api.sluzen.network", SLUZEN_NETWORK: "xrpl:0" });
    expect(errors.some((e) => e.includes("SLUZEN_API_BASE"))).toBe(true);
  });

  it.each(["http://127.0.0.1:1", "http://localhost:9999", "http://[::1]:8080"])(
    "loopback http %s allowed (local facilitator mocks)",
    (apiBase) => {
      const { errors } = load({ SLUZEN_API_BASE: apiBase, SLUZEN_NETWORK: "xrpl:1" });
      expect(errors).toHaveLength(0);
    },
  );

  it("unknown host without SLUZEN_NETWORK → error (no substring guessing)", () => {
    const { errors } = load({ SLUZEN_API_BASE: "https://testnet-proxy.evil.example" });
    expect(errors.some((e) => e.includes("SLUZEN_NETWORK"))).toBe(true);
  });

  it.each(["xrpl", "XRPL:1", "xrpl:x", "1", "xrpl:1 "])(
    "SLUZEN_NETWORK %j → error",
    (network) => {
      const { errors } = load({ SLUZEN_API_BASE: "https://api-testnet.sluzen.network", SLUZEN_NETWORK: network });
      expect(errors.some((e) => e.includes("SLUZEN_NETWORK"))).toBe(true);
    },
  );

  it.each(["0", "500", "999", "30001", "40000", "3e9", "1.5", "abc", "0x10"])(
    "SLUZEN_TIMEOUT_MS %j out of 1000..30000 integer range → error",
    (t) => {
      const { errors } = load({ SLUZEN_API_BASE: "https://api-testnet.sluzen.network", SLUZEN_TIMEOUT_MS: t });
      expect(errors.some((e) => e.includes("SLUZEN_TIMEOUT_MS"))).toBe(true);
    },
  );

  it.each(["1000", "8000", "30000"])("SLUZEN_TIMEOUT_MS %j in range → ok", (t) => {
    const { errors, cfg } = load({ SLUZEN_API_BASE: "https://api-testnet.sluzen.network", SLUZEN_TIMEOUT_MS: t });
    expect(errors).toHaveLength(0);
    expect(cfg?.timeoutMs).toBe(Number(t));
  });

  it("unparseable apiBase → error, no throw", () => {
    const { errors } = load({ SLUZEN_API_BASE: "not a url", SLUZEN_NETWORK: "xrpl:1" });
    expect(errors.some((e) => e.includes("SLUZEN_API_BASE"))).toBe(true);
  });
});
