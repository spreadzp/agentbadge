import {
  AccountCreateTransaction,
  Client,
  Hbar,
  PrivateKey,
  type PublicKey,
} from "@hiero-ledger/sdk";
import { X402HederaConfigError } from "./errors.js";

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
  /** Sensitive key material returned only so the caller can persist it in its own secret store. Never log or commit it. */
  privateKey: string;
};

export function buildHederaAgentAccountTransaction(
  options: HederaAgentAccountOptions = {},
): {
  transaction: AccountCreateTransaction;
  privateKey: PrivateKey;
  publicKey: PublicKey;
} {
  if ((options.keyType ?? "ECDSA") !== "ECDSA") {
    throw new X402HederaConfigError("only ECDSA agent keys are supported");
  }
  const initialBalanceHbar = options.initialBalanceHbar ?? 1;
  const numericBalance = Number(initialBalanceHbar);
  if (!Number.isFinite(numericBalance) || numericBalance <= 0) {
    throw new X402HederaConfigError("initialBalanceHbar must be a positive number");
  }

  const privateKey = options.newAccountPrivateKey ?? PrivateKey.generateECDSA();
  const publicKey = privateKey.publicKey;
  const transaction = new AccountCreateTransaction()
    .setKey(publicKey)
    .setInitialBalance(new Hbar(numericBalance));
  if (options.accountMemo) transaction.setAccountMemo(options.accountMemo);

  return { transaction, privateKey, publicKey };
}

function resolveClient(input: Client | HederaAgentAccountOperatorConfig): Client {
  if (input instanceof Client) return input;
  const client = input.client ?? Client.forName(input.network ?? "testnet");
  if (input.operatorAccountId && input.operatorPrivateKey) {
    client.setOperator(input.operatorAccountId, input.operatorPrivateKey);
  }
  return client;
}

export async function createHederaAgentAccount(
  clientOrConfig: Client | HederaAgentAccountOperatorConfig,
  options: HederaAgentAccountOptions = {},
): Promise<HederaAgentAccountResult> {
  const client = resolveClient(clientOrConfig);
  const { transaction, privateKey, publicKey } = buildHederaAgentAccountTransaction(options);
  const response = await transaction.execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.accountId) {
    throw new X402HederaConfigError("Hedera account creation receipt did not include accountId");
  }
  return {
    accountId: receipt.accountId.toString(),
    publicKey: publicKey.toStringDer(),
    privateKey: privateKey.toStringDer(),
  };
}
