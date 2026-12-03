export declare const DEFAULT_BLOCKY402_TESTNET_URL = "https://api.testnet.blocky402.com";
export type HederaX402Network = "hedera:testnet" | "hedera:mainnet";
export type HederaX402Config = {
    network: HederaX402Network;
    facilitatorUrl?: string;
    asset?: string;
    payTo: string;
    maxAmountRequired?: string;
    facilitatorTimeoutMs?: number;
};
export type NormalizedHederaX402Config = Required<Pick<HederaX402Config, "network" | "facilitatorUrl" | "asset" | "payTo">> & Pick<HederaX402Config, "maxAmountRequired" | "facilitatorTimeoutMs">;
export declare function normalizeHederaX402Config(config: HederaX402Config): NormalizedHederaX402Config;
