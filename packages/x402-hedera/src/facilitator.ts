import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
} from "@x402/core/server";
import type { SupportedKind } from "@x402/core/types";
import { X402HederaConfigError } from "./errors.js";
import type { HederaX402Network } from "./config.js";

export function blocky402Facilitator(
  url: string,
  options: { timeoutMs?: number } = {},
): HTTPFacilitatorClient {
  return new HTTPFacilitatorClient({ url, timeoutMs: options.timeoutMs });
}

export async function assertFacilitatorSupportsHedera(
  facilitator: FacilitatorClient,
  network: HederaX402Network,
): Promise<SupportedKind> {
  let supported;
  try {
    supported = await facilitator.getSupported();
  } catch (error) {
    throw new X402HederaConfigError(
      `facilitator /supported check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const kind = supported.kinds.find(
    (entry) => entry.x402Version === 2 && entry.scheme === "exact" && entry.network === network,
  );
  if (!kind) {
    throw new X402HederaConfigError(
      `facilitator does not support x402 v2 exact payments on ${network}`,
    );
  }
  return kind;
}
