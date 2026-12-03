/**
 * Hedera x402 commerce config section (EPIC-283, SLICE-283-2).
 *
 * This feature is deliberately self-contained: malformed optional config is
 * reported on `configError` so wiring can leave the namespace offline without
 * taking down unrelated server surfaces.
 */

import type { HederaCommerceEnvConfig } from "./hedera-commerce-types";
import { ACCOUNT_ID_RE, booleanFlag, isUrl } from "./validators";

const DEFAULT_FACILITATOR_URL = "https://api.testnet.blocky402.com";
const DEFAULT_PING_PRICE_ATOMIC = "100000"; // 0.001 HBAR in tinybars

function validNetwork(value: string): value is HederaCommerceEnvConfig["network"] {
  return value === "hedera:testnet" || value === "hedera:mainnet";
}

export function loadHederaCommerce(): HederaCommerceEnvConfig {
  const enabled = booleanFlag("X402_HEDERA_ENABLED");
  const networkRaw =
    process.env.HEDERA_X402_NETWORK ??
    `hedera:${process.env.HEDERA_NETWORK ?? "testnet"}`;
  const network = validNetwork(networkRaw) ? networkRaw : "hedera:testnet";
  const facilitatorUrl =
    process.env.HEDERA_X402_FACILITATOR_URL?.trim() || DEFAULT_FACILITATOR_URL;
  const payTo = process.env.HEDERA_X402_PAYTO?.trim() || undefined;
  const asset = process.env.HEDERA_X402_ASSET?.trim() || "0.0.0";
  const priceAtomic =
    process.env.HEDERA_X402_PRICE_ATOMIC?.trim() || DEFAULT_PING_PRICE_ATOMIC;

  const errors: string[] = [];
  if (!validNetwork(networkRaw)) {
    errors.push(`Invalid HEDERA_X402_NETWORK: expected hedera:testnet or hedera:mainnet, got "${networkRaw}"`);
  }
  if (!isUrl(facilitatorUrl) || !facilitatorUrl.startsWith("https://")) {
    errors.push("Invalid HEDERA_X402_FACILITATOR_URL: expected https URL");
  }
  if (enabled && !payTo) {
    errors.push("Missing required env var when X402_HEDERA_ENABLED=true: HEDERA_X402_PAYTO");
  }
  if (payTo && !ACCOUNT_ID_RE.test(payTo)) {
    errors.push(`Invalid HEDERA_X402_PAYTO: expected format 0.0.X, got "${payTo}"`);
  }
  if (!ACCOUNT_ID_RE.test(asset)) {
    errors.push(`Invalid HEDERA_X402_ASSET: expected 0.0.0 or HTS token id, got "${asset}"`);
  }
  if (!/^\d+$/.test(priceAtomic) || BigInt(priceAtomic) <= 0n) {
    errors.push("Invalid HEDERA_X402_PRICE_ATOMIC: expected positive integer atomic amount");
  }

  return {
    enabled,
    network,
    facilitatorUrl,
    payTo,
    asset,
    priceAtomic,
    configError: errors.length ? errors.join("; ") : undefined,
  };
}
