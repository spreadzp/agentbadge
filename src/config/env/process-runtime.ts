/**
 * Process-runtime config section (EPIC-245, SLICE-245-1).
 * Optional — only loaded when PROCESS_RUNTIME_ENABLED=true.
 * off → полный байпас: consumers check config.processRuntime?.enabled.
 */

import type { ProcessRuntimeEnvConfig } from "./types";
import type { ProcessScExecutorConfig } from "./process-runtime-types";
import { booleanFlag } from "./validators";

const HEX_ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;

/**
 * 245-10: chain-executor contour — independent of ARC_NETWORK (prod
 * venue stays mainnet; the sc dogfood runs testnet). Fail-closed:
 * any malformed value is a boot error, never a silent skip — the
 * executor moves real escrow.
 */
function loadScExecutor(
  errors: string[],
  chainId: number | undefined,
): ProcessScExecutorConfig | undefined {
  if (!booleanFlag("PROCESS_SC_EXECUTOR_ENABLED")) return undefined;
  const usdcRaw = process.env.PROCESS_SC_USDC_TOKEN ?? "";
  if (!HEX_ADDR.test(usdcRaw)) {
    errors.push(
      "PROCESS_SC_USDC_TOKEN is required when PROCESS_SC_EXECUTOR_ENABLED=true (0x + 40 hex)",
    );
  }
  const evalRaw = process.env.PROCESS_SC_EVALUATOR;
  if (evalRaw !== undefined && evalRaw !== "" && !HEX_ADDR.test(evalRaw)) {
    errors.push("Invalid PROCESS_SC_EVALUATOR: expected 0x + 40 hex");
  }
  // Default pins the public arc-testnet endpoint (mirror of the
  // chain.ts testnet fallback) — crucially we NEVER inherit
  // ARC_RPC_URL here: that variable belongs to the venue contour,
  // which is mainnet in prod; silently reusing it would sign
  // testnet-context txs against mainnet.
  // SC-scoped role keys (245-10): the ref contract enforces
  // client != provider != evaluator — with ops alone the contour
  // cannot even create a job. Both keys are REQUIRED when the
  // executor is enabled; reusing venue keys is refused by design
  // (they sign on mainnet, their compromise blast radius is ours).
  const providerKey = process.env.PROCESS_SC_PROVIDER_KEY;
  const evaluatorKey = process.env.PROCESS_SC_EVALUATOR_KEY;
  for (const [name, key] of [
    ["PROCESS_SC_PROVIDER_KEY", providerKey],
    ["PROCESS_SC_EVALUATOR_KEY", evaluatorKey],
  ] as const) {
    if (!key || !HEX_KEY.test(key)) {
      errors.push(`${name} is required when PROCESS_SC_EXECUTOR_ENABLED=true (0x + 64 hex)`);
    }
  }
  const rpcUrl = process.env.PROCESS_SC_RPC_URL;
  if (rpcUrl !== undefined && rpcUrl !== "" && !/^https:\/\//.test(rpcUrl)) {
    errors.push("Invalid PROCESS_SC_RPC_URL: https only — signed txs go through it");
  }
  // Contour agreement: testnet executor on a mainnet-pinned runtime
  // (or vice versa) is a config error — wallets and escrow must live
  // on the same chain. 5042 = Arc mainnet, 5042002 = Arc testnet.
  const TESTNET = 5042002;
  if (chainId !== TESTNET) {
    errors.push(
      `PROCESS_SC_EXECUTOR requires PROCESS_RUNTIME_CHAIN_ID=${TESTNET} ` +
      `(arc testnet) — got ${chainId ?? "unset"}; mainnet escrow is not wired`,
    );
  }
  return {
    usdcToken: usdcRaw as `0x${string}`,
    rpcUrl:
      rpcUrl === undefined || rpcUrl === ""
        ? "https://rpc.blockdaemon.testnet.arc.io"
        : rpcUrl,
    evaluator:
      evalRaw === undefined || evalRaw === ""
        ? undefined
        : (evalRaw as `0x${string}`),
    providerKey:
      providerKey && HEX_KEY.test(providerKey)
        ? (providerKey as `0x${string}`)
        : undefined,
    evaluatorKey:
      evaluatorKey && HEX_KEY.test(evaluatorKey)
        ? (evaluatorKey as `0x${string}`)
        : undefined,
  };
}

export function loadProcessRuntime(
  errors: string[],
): ProcessRuntimeEnvConfig | undefined {
  if (!booleanFlag("PROCESS_RUNTIME_ENABLED")) return undefined;

  // 245-5 sweeper cadence — conservative default; validated eagerly so
  // a bad value fails boot rather than silently mis-scheduling wakes.
  const sweepIntervalMs = Number(
    process.env.PROCESS_SWEEP_INTERVAL_MS ?? 30_000,
  );
  if (
    !Number.isInteger(sweepIntervalMs) ||
    sweepIntervalMs < 1_000 ||
    sweepIntervalMs > 3_600_000
  ) {
    errors.push(
      "Invalid PROCESS_SWEEP_INTERVAL_MS: expected integer ms in [1000, 3600000]",
    );
  }

  // 245-9 audit M-4: executor timeout — a hung adapter must not park a
  // claim until lease expiry. Bounded eagerly like the sweep cadence.
  const executorTimeoutMs = Number(
    process.env.PROCESS_EXECUTOR_TIMEOUT_MS ?? 25_000,
  );
  if (
    !Number.isInteger(executorTimeoutMs) ||
    executorTimeoutMs < 100 ||
    executorTimeoutMs > 600_000
  ) {
    errors.push(
      "Invalid PROCESS_EXECUTOR_TIMEOUT_MS: expected integer ms in [100, 600000]",
    );
  }

  // R2 H-1 + R3 H-4: wallet ownership binds to the deployment chain —
  // an eip155 ref on a foreign chain is NOT the same identity.
  // MANDATORY when the runtime is enabled: without the pin the check
  // layer matches any chain's ref — cross-chain identity confusion.
  const chainIdRaw = process.env.PROCESS_RUNTIME_CHAIN_ID;
  let chainId: number | undefined;
  if (chainIdRaw === undefined || chainIdRaw === "") {
    errors.push(
      "PROCESS_RUNTIME_CHAIN_ID is required when PROCESS_RUNTIME_ENABLED=true (wallet identity pins eip155:<chainId>)",
    );
  } else {
    // Decimal digits only (R4 M-10): Number() also accepts "0x1",
    // "1e3", whitespace-padded — all would silently pin a different
    // chain than the operator meant.
    chainId = /^\d+$/.test(chainIdRaw) ? Number(chainIdRaw) : NaN;
    if (!Number.isInteger(chainId) || chainId <= 0) {
      errors.push(
        "Invalid PROCESS_RUNTIME_CHAIN_ID: expected positive integer chain id",
      );
    }
  }

  // R2 H-5: single-runner mode — when every replica must know it is
  // the only sweeper/dispatch. Off by default; fencing + claim CAS
  // already make multi-replica safe, this is the stricter posture.
  const singleRunner = booleanFlag("PROCESS_RUNTIME_SINGLE_RUNNER");

  const scExecutor = loadScExecutor(errors, chainId);

  return {
    enabled: true,
    sweepIntervalMs,
    executorTimeoutMs,
    chainId,
    singleRunner,
    scExecutor,
  };
}
