/**
 * Process-runtime config section (EPIC-245, SLICE-245-1).
 * Optional — only loaded when PROCESS_RUNTIME_ENABLED=true.
 * off → полный байпас: consumers check config.processRuntime?.enabled.
 */

import type { ProcessRuntimeEnvConfig } from "./types";
import { booleanFlag } from "./validators";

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

  return { enabled: true, sweepIntervalMs, executorTimeoutMs, chainId, singleRunner };
}
