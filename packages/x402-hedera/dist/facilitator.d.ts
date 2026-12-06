import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import type { SupportedKind } from "@x402/core/types";
import type { HederaX402Network } from "./config.js";
export declare function blocky402Facilitator(url: string, options?: {
    timeoutMs?: number;
}): HTTPFacilitatorClient;
export declare function assertFacilitatorSupportsHedera(facilitator: FacilitatorClient, network: HederaX402Network): Promise<SupportedKind>;
