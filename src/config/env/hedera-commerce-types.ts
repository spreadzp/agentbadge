/** Hedera x402 commerce config (EPIC-283, SLICE-283-2). */
export interface HederaCommerceEnvConfig {
  /** Master feature flag — X402_HEDERA_ENABLED=true. */
  enabled: boolean;
  /** CAIP-2 Hedera network advertised in payment requirements. */
  network: "hedera:testnet" | "hedera:mainnet";
  /** Blocky402-compatible facilitator base URL. */
  facilitatorUrl: string;
  /** Hedera account receiving payments when enabled. */
  payTo?: string;
  /** HBAR (`0.0.0`) or HTS token id. */
  asset: string;
  /** Atomic asset units: tinybars for HBAR. */
  priceAtomic: string;
  /** Non-fatal feature-local validation error; wiring refuses to mount. */
  configError?: string;
}
