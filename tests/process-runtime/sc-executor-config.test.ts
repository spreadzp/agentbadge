/**
 * SLICE-245-10: sc-executor config loader — fail-closed validation.
 */
import { afterEach, describe, expect, it } from "vitest";
import { loadProcessRuntime } from "../../src/config/env/process-runtime";

const ENVS = [
  "PROCESS_RUNTIME_ENABLED",
  "PROCESS_RUNTIME_CHAIN_ID",
  "PROCESS_SC_EXECUTOR_ENABLED",
  "PROCESS_SC_USDC_TOKEN",
  "PROCESS_SC_RPC_URL",
  "PROCESS_SC_EVALUATOR",
  "PROCESS_SC_PROVIDER_KEY",
  "PROCESS_SC_EVALUATOR_KEY",
] as const;

const snapshot = new Map<string, string | undefined>();
for (const e of ENVS) snapshot.set(e, process.env[e]);

afterEach(() => {
  for (const e of ENVS) {
    const v = snapshot.get(e);
    if (v === undefined) delete process.env[e];
    else process.env[e] = v;
  }
});

const USDC = "0x3600000000000000000000000000000000000000";
const PKEY = "0x" + "11".repeat(32);
const EKEY = "0x" + "22".repeat(32);
const SC_KEYS = {
  PROCESS_SC_PROVIDER_KEY: PKEY,
  PROCESS_SC_EVALUATOR_KEY: EKEY,
};

function enable(sc: Record<string, string> = {}) {
  process.env.PROCESS_RUNTIME_ENABLED = "true";
  process.env.PROCESS_RUNTIME_CHAIN_ID = "5042002";
  for (const [k, v] of Object.entries(sc)) process.env[k] = v;
}

describe("PROCESS_SC_EXECUTOR config (245-10)", () => {
  it("absent flag → no scExecutor section (audit-gate default)", () => {
    enable();
    const errors: string[] = [];
    const cfg = loadProcessRuntime(errors);
    expect(errors).toEqual([]);
    expect(cfg?.scExecutor).toBeUndefined();
  });

  it("enabled without usdc token → boot error, no section", () => {
    enable({ PROCESS_SC_EXECUTOR_ENABLED: "true" });
    const errors: string[] = [];
    loadProcessRuntime(errors);
    expect(errors.some((e) => e.includes("PROCESS_SC_USDC_TOKEN"))).toBe(true);
  });

  it("enabled on mainnet chainId → refused (contour agreement)", () => {
    process.env.PROCESS_RUNTIME_ENABLED = "true";
    process.env.PROCESS_RUNTIME_CHAIN_ID = "5042";
    process.env.PROCESS_SC_EXECUTOR_ENABLED = "true";
    process.env.PROCESS_SC_USDC_TOKEN = USDC;
    const errors: string[] = [];
    loadProcessRuntime(errors);
    expect(errors.some((e) => e.includes("5042002"))).toBe(true);
  });

  it("valid config → section with default testnet rpc, never ARC_RPC_URL", () => {
    process.env.ARC_RPC_URL = "https://rpc.mainnet.arc.io";
    enable({
      PROCESS_SC_EXECUTOR_ENABLED: "true",
      PROCESS_SC_USDC_TOKEN: USDC,
      ...SC_KEYS,
    });
    const errors: string[] = [];
    const cfg = loadProcessRuntime(errors);
    expect(errors).toEqual([]);
    expect(cfg?.scExecutor?.usdcToken).toBe(USDC);
    expect(cfg?.scExecutor?.rpcUrl).toBe("https://rpc.blockdaemon.testnet.arc.io");
    expect(cfg?.scExecutor?.rpcUrl).not.toContain("mainnet");
    delete process.env.ARC_RPC_URL;
  });

  it("missing SC role keys → boot error (ref contract distinctness)", () => {
    enable({
      PROCESS_SC_EXECUTOR_ENABLED: "true",
      PROCESS_SC_USDC_TOKEN: USDC,
    });
    const errors: string[] = [];
    loadProcessRuntime(errors);
    expect(errors.some((e) => e.includes("PROCESS_SC_PROVIDER_KEY"))).toBe(true);
    expect(errors.some((e) => e.includes("PROCESS_SC_EVALUATOR_KEY"))).toBe(true);
  });

  it("explicit rpc override wins; non-https refused", () => {
    enable({
      PROCESS_SC_EXECUTOR_ENABLED: "true",
      PROCESS_SC_USDC_TOKEN: USDC,
      PROCESS_SC_RPC_URL: "http://evil.example.com",
      ...SC_KEYS,
    });
    const errors: string[] = [];
    loadProcessRuntime(errors);
    expect(errors.some((e) => e.includes("PROCESS_SC_RPC_URL"))).toBe(true);
  });
});
