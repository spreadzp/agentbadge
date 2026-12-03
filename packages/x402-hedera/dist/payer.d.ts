import { x402Client } from "@x402/core/client";
import { PrivateKey, type ClientHederaSigner } from "@x402/hedera";
import type { HederaX402Network } from "./config.js";
export declare const DEFAULT_HBAR_PER_PAYMENT_CAP_ATOMIC = "10000000";
export declare const DEFAULT_HBAR_SESSION_CAP_ATOMIC = "100000000";
export type HederaPayerClientConfig = {
    accountId: string;
    privateKey: string | PrivateKey;
    network: HederaX402Network;
    asset?: string;
    maxAmountPerPaymentAtomic?: string;
    maxSessionAmountAtomic?: string | false;
};
export declare function createHederaPayerSigner(config: HederaPayerClientConfig): ClientHederaSigner;
export declare function createHederaPayerClient(config: HederaPayerClientConfig): x402Client;
export declare function wrapFetchWithHederaPayment(fetchFn: typeof globalThis.fetch, payer: x402Client | HederaPayerClientConfig): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
