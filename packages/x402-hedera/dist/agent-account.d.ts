import { AccountCreateTransaction, Client, PrivateKey, type PublicKey } from "@hiero-ledger/sdk";
export type HederaAgentAccountOptions = {
    initialBalanceHbar?: number | string;
    keyType?: "ECDSA";
    accountMemo?: string;
    newAccountPrivateKey?: PrivateKey;
};
export type HederaAgentAccountOperatorConfig = {
    network?: "testnet" | "mainnet";
    operatorAccountId?: string;
    operatorPrivateKey?: string | PrivateKey;
    client?: Client;
};
export type HederaAgentAccountResult = {
    accountId: string;
    publicKey: string;
    privateKey: string;
};
export declare function buildHederaAgentAccountTransaction(options?: HederaAgentAccountOptions): {
    transaction: AccountCreateTransaction;
    privateKey: PrivateKey;
    publicKey: PublicKey;
};
export declare function createHederaAgentAccount(clientOrConfig: Client | HederaAgentAccountOperatorConfig, options?: HederaAgentAccountOptions): Promise<HederaAgentAccountResult>;
