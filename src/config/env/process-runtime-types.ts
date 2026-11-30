/**
 * Process-runtime env config types (EPIC-245, SLICE-245-1).
 * Separate file per env-section convention (*-types.ts) —
 * types.ts stays under the max-lines limit.
 */

/**
 * Present only when PROCESS_RUNTIME_ENABLED=true; absent →
 * full bypass for consumers (D-245 landmine).
 */
export interface ProcessRuntimeEnvConfig {
  enabled: true;
  /** PROCESS_SWEEP_INTERVAL_MS — sweeper drain cadence (245-5). */
  sweepIntervalMs: number;
  /** PROCESS_EXECUTOR_TIMEOUT_MS — per-executor timeout (245-9 audit M-4). */
  executorTimeoutMs: number;
  /** PROCESS_RUNTIME_CHAIN_ID — eip155 chain the runtime pins; wallet
   *  refs on other chains don't satisfy ownership (R2 H-1). */
  chainId?: number;
  /** PROCESS_RUNTIME_SINGLE_RUNNER — when true, boot refuses unless
   *  this is the only sweeper/dispatch replica (R2 H-5 advisory). */
  singleRunner: boolean;
}
