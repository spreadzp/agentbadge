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
  /** PROCESS_SC_EXECUTOR_ENABLED — chain executor wiring (245-10). */
  scExecutor?: ProcessScExecutorConfig;
}

/**
 * Supply-chain chain-executor section (SLICE-245-10). Present only
 * when PROCESS_SC_EXECUTOR_ENABLED=true. Absent → settle refuses
 * SC_EXECUTOR_UNCONFIGURED (fail-closed, no live funds — the 245-9
 * audit gate posture stays the default).
 *
 * Isolation invariant: the executor contour is INDEPENDENT of
 * ARC_NETWORK — prod serves venue on mainnet while the supply-chain
 * dogfood runs on testnet. PROCESS_RUNTIME_CHAIN_ID pins the wallet
 * identity chain; the executor must agree with it.
 */
export interface ProcessScExecutorConfig {
  /** PROCESS_SC_USDC_TOKEN — ERC-20 the hop escrows move. */
  usdcToken: `0x${string}`;
  /** PROCESS_SC_RPC_URL — validated by the same host allowlist as
   *  the venue contour (arc-audit C-2: signed txs go through it). */
  rpcUrl?: string;
  /** PROCESS_SC_EVALUATOR — onchain evaluator EOA override; default
   *  derives from evaluatorKey. */
  evaluator?: `0x${string}`;
  /** PROCESS_SC_PROVIDER_KEY — signs provider-only calls (setBudget,
   *  submit). SC-scoped deliberately: ARC_VENUE_* keys belong to the
   *  live mainnet venue and are never reused here. */
  providerKey?: `0x${string}`;
  /** PROCESS_SC_EVALUATOR_KEY — signs complete(). Same scoping. */
  evaluatorKey?: `0x${string}`;
}
