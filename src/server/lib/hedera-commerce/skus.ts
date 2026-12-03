/** Price constants in tinybars for Hedera-commerce SKUs. */
export const HEDERA_SKU_PRICES_ATOMIC = {
  scanReport: "1000000", // 0.01 HBAR
  eaasEvaluate: "500000", // 0.005 HBAR
  marketFeed: "200000", // 0.002 HBAR
} as const;

export const HEDERA_SKU_BY_PATH: Record<string, string> = {
  "/api/v1/hedera-commerce/ping-paid": "hedera:ping-paid",
  "/api/v1/hedera-commerce/scan-report": "hedera:scan-report",
  "/api/v1/hedera-commerce/eaas-evaluate": "hedera:eaas-evaluate",
  "/api/v1/hedera-commerce/market-feed": "hedera:market-feed",
};
