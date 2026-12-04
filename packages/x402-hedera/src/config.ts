import {
  HBAR_ASSET_ID,
  isSupportedHederaNetwork,
  isValidHederaAsset,
  isValidHederaEntityId,
} from "@x402/hedera";
import { X402HederaConfigError } from "./errors.js";

export const DEFAULT_BLOCKY402_TESTNET_URL = "https://api.testnet.blocky402.com";

export type HederaX402Network = "hedera:testnet" | "hedera:mainnet";

export type HederaX402Config = {
  network: HederaX402Network;
  facilitatorUrl?: string;
  asset?: string;
  payTo: string;
  maxAmountRequired?: string;
  facilitatorTimeoutMs?: number;
};

export type NormalizedHederaX402Config = Required<
  Pick<HederaX402Config, "network" | "facilitatorUrl" | "asset" | "payTo">
> &
  Pick<HederaX402Config, "maxAmountRequired" | "facilitatorTimeoutMs">;

function assertAtomicAmount(value: string, field: string): void {
  if (!/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new X402HederaConfigError(`${field} must be a positive integer atomic amount`);
  }
}

function normalizeFacilitatorUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new X402HederaConfigError("facilitatorUrl must be a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new X402HederaConfigError("facilitatorUrl must use https");
  }
  if (parsed.username || parsed.password) {
    throw new X402HederaConfigError("facilitatorUrl must not embed credentials");
  }
  return parsed.toString().replace(/\/$/, "");
}

export function normalizeHederaX402Config(
  config: HederaX402Config,
): NormalizedHederaX402Config {
  if (!isSupportedHederaNetwork(config.network)) {
    throw new X402HederaConfigError(`unsupported Hedera network: ${String(config.network)}`);
  }
  if (!config.payTo || !isValidHederaEntityId(config.payTo)) {
    throw new X402HederaConfigError("payTo must be a Hedera account id like 0.0.1234");
  }

  const asset = config.asset ?? HBAR_ASSET_ID;
  if (!isValidHederaAsset(asset)) {
    throw new X402HederaConfigError("asset must be 0.0.0 (HBAR) or an HTS token id");
  }
  if (config.maxAmountRequired !== undefined) {
    assertAtomicAmount(config.maxAmountRequired, "maxAmountRequired");
  }

  const facilitatorUrl = config.facilitatorUrl ??
    (config.network === "hedera:testnet" ? DEFAULT_BLOCKY402_TESTNET_URL : undefined);
  if (!facilitatorUrl) {
    throw new X402HederaConfigError(
      "facilitatorUrl is required for hedera:mainnet; testnet is the only default",
    );
  }
  if (
    config.facilitatorTimeoutMs !== undefined &&
    (!Number.isInteger(config.facilitatorTimeoutMs) || config.facilitatorTimeoutMs <= 0)
  ) {
    throw new X402HederaConfigError("facilitatorTimeoutMs must be a positive integer");
  }

  return {
    network: config.network,
    facilitatorUrl: normalizeFacilitatorUrl(facilitatorUrl),
    asset,
    payTo: config.payTo,
    maxAmountRequired: config.maxAmountRequired,
    facilitatorTimeoutMs: config.facilitatorTimeoutMs,
  };
}
