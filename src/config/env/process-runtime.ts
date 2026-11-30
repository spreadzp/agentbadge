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

  return { enabled: true, sweepIntervalMs, executorTimeoutMs };
}
