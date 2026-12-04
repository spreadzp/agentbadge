/** EPIC-283 SLICE-283-4: Hedera-native paid commerce SKUs. */
import type { ServiceSku } from "../types";
import type { CatalogSources } from "../sources";

export const HEDERA_SKU_IDS = {
  scanReport: "hedera:scan-report",
  eaasEvaluate: "hedera:eaas-evaluate",
  marketFeed: "hedera:market-feed",
} as const;

const SCAN_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    url: { type: "string", description: "Public http(s) target to scan" },
    bundles: {
      type: "array",
      items: { type: "string" },
      maxItems: 5,
      description: "Optional agent-readiness rule bundle ids",
    },
  },
  required: ["url"],
};

const EAAS_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    policy: {
      type: "string",
      enum: ["deliverable-present", "hash-match", "readiness-scan"],
    },
    deliverable: {
      type: "object",
      description: "Inline deliverable object, or object containing uri",
    },
    deliverableUri: { type: "string" },
    expectedHash: { type: "string" },
  },
  required: ["policy", "deliverable"],
};

export function hederaCommerceSkus(
  src: CatalogSources["hederaCommerce"],
): ServiceSku[] {
  const enabled = src?.enabled ?? false;
  const common = {
    surface: "hedera" as const,
    auth: "x402" as const,
    pricing: "per_call" as const,
    price_usd: null,
    enabled,
  };
  return [
    {
      ...common,
      sku_id: HEDERA_SKU_IDS.scanReport,
      name: "Legacy Hedera hackathon scan report",
      description:
        "Metered agent-readiness scan report for a public target, paid in HBAR over x402. Price is 0.001 HBAR base + 0.00005 HBAR per estimated rule (0.012 HBAR cap); use /api/v1/hedera-commerce/scan-report/quote for the exact estimate.",
      pricing: "dynamic",
      price_native: { amount: "0.012", currency: "HBAR" },
      endpoint: { method: "POST", path: "/api/v1/hedera-commerce/scan-report" },
      input_schema: SCAN_SCHEMA,
      input_example: { url: "https://agentbadge.xyz", bundles: ["discovery-crawling"] },
      capabilities: ["agent-readiness", "scan-report", "rules-evaluated"],
    },
    {
      ...common,
      sku_id: HEDERA_SKU_IDS.eaasEvaluate,
      name: "Legacy Hedera hackathon EaaS evaluation",
      description:
        "Run one Evaluation-as-a-Service policy against a deliverable and receive pass/reason/evidence, paid in HBAR over x402.",
      price_native: { amount: "0.005", currency: "HBAR" },
      endpoint: { method: "POST", path: "/api/v1/hedera-commerce/eaas-evaluate" },
      input_schema: EAAS_SCHEMA,
      input_example: {
        policy: "deliverable-present",
        deliverable: { artifact: "demo" },
      },
      capabilities: ["eaas", "policy-evaluation", "verdict"],
    },
    {
      ...common,
      sku_id: HEDERA_SKU_IDS.marketFeed,
      name: "Legacy Hedera hackathon market catalog feed",
      description:
        "Timestamped deterministic snapshot of the machine-readable service catalog with hashes, paid in HBAR over x402.",
      price_native: { amount: "0.002", currency: "HBAR" },
      endpoint: { method: "GET", path: "/api/v1/hedera-commerce/market-feed" },
      input_schema: { type: "object", additionalProperties: false, required: [] },
      input_example: {},
      capabilities: ["market-discovery", "service-catalog", "snapshot"],
    },
  ];
}
