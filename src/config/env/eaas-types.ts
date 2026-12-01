/**
 * EaaS env config types (EPIC-154). Separate file per env-section
 * convention (*-types.ts) — types.ts stays under the max-lines limit.
 */

/**
 * Evaluator-as-a-Service config (EPIC-154, SLICE-154-1).
 * Present only when ARC_EAAS_ENABLED=true; absent = feature off.
 */
export interface EaasEnvConfig {
  enabled: boolean;
  /** EIP-712 verdict signer EOA private key — NOT ARC_EVALUATOR_KEY. */
  signerKey: string;
  /** VerdictStore backend — json (default) | sqlite. */
  store: "json" | "sqlite";
  /** SLICE-154-2: flat per-verdict price, "$x.xx" USDC (ARC_EAAS_VERDICT_USD atomic → dollar). */
  verdictUsd: string;
  /** SLICE-154-2: readiness-scan price override (ARC_EAAS_SCAN_USD). */
  scanUsd: string;
  /** SLICE-154-2: deliverable.data size cap in bytes (ARC_EAAS_MAX_BYTES). */
  maxBytes: number;
  /** SLICE-154-2: per-consumer + global requests/min cap (ARC_EAAS_RATE_RPM). */
  rateRpm: number;
  /** SLICE-154-3: fee per external-job evaluate (ARC_EAAS_EVAL_USD). */
  evalUsd: string;
  /** SLICE-154-3: settle tx aborts when estimateGas > cap (ARC_EAAS_GAS_CAP). */
  gasCap: number;
  /** SLICE-154-4: anchor each verdict in an onchain memo (ARC_EAAS_MEMO_ANCHOR, default 1). */
  memoAnchor: boolean;
  /** SLICE-154-4: anchor retry attempts before status "failed" (ARC_EAAS_ANCHOR_RETRIES). */
  anchorRetries: number;
  /** SLICE-154-5: basic-tier subscription price, "$x.xx" (ARC_EAAS_TIER_BASIC_USD atomic). */
  tierBasicUsd: string;
  /** SLICE-154-5: pro-tier subscription price, "$x.xx" (ARC_EAAS_TIER_PRO_USD atomic). */
  tierProUsd: string;
  /** SLICE-154-5: tier→{quota,policies} (ARC_EAAS_TIER_QUOTAS JSON); ["*"]=all. */
  tierQuotas: Record<string, { quota: number; policies: string[] }>;
  /** SLICE-154-6: HMAC secret for webhook signatures (ARC_EAAS_WEBHOOK_SECRET). */
  webhookSecret?: string;
  /** SLICE-154-6: async request timeout, seconds (ARC_EAAS_ASYNC_TIMEOUT_S, default 120). */
  asyncTimeoutSec: number;
  chainEnabled: boolean; // SLICE-172-2 (ARC_CHAIN_ENABLED, default 1)
  chainFlushMs: number;  // SLICE-172-3 (ARC_CHAIN_FLUSH_MS, default 24h)
}
