import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import {
  HBAR_ASSET_ID,
  PrivateKey,
  createClientHederaSigner,
  isSupportedHederaNetwork,
  isValidHederaAsset,
  isValidHederaEntityId,
  type ClientHederaSigner,
} from "@x402/hedera";
import { ExactHederaScheme as ExactHederaClientScheme } from "@x402/hedera/exact/client";
import { X402HederaConfigError } from "./errors.js";
import type { HederaX402Network } from "./config.js";

export const DEFAULT_HBAR_PER_PAYMENT_CAP_ATOMIC = "10000000";
export const DEFAULT_HBAR_SESSION_CAP_ATOMIC = "100000000";

export type HederaPayerClientConfig = {
  accountId: string;
  privateKey: string | PrivateKey;
  network: HederaX402Network;
  asset?: string;
  maxAmountPerPaymentAtomic?: string;
  maxSessionAmountAtomic?: string | false;
};

function assertAtomic(value: string, field: string): void {
  if (!/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new X402HederaConfigError(`${field} must be a positive integer atomic amount`);
  }
}

function parsePrivateKey(privateKey: string | PrivateKey): PrivateKey {
  if (privateKey instanceof PrivateKey) return privateKey;
  const normalized = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey;
  try {
    // Raw 32-byte hex keys are ambiguous to Hiero's generic fromString parser
    // and may be interpreted with the wrong key algorithm. AgentBadge payer
    // accounts are ECDSA, so parse the common hex form explicitly. DER-encoded
    // keys still go through the generic parser.
    if (/^[0-9a-fA-F]{64}$/.test(normalized)) {
      return PrivateKey.fromStringECDSA(normalized);
    }
    return PrivateKey.fromString(normalized);
  } catch {
    throw new X402HederaConfigError("privateKey is not a valid Hedera private key");
  }
}

export function createHederaPayerSigner(
  config: HederaPayerClientConfig,
): ClientHederaSigner {
  if (!isValidHederaEntityId(config.accountId)) {
    throw new X402HederaConfigError("accountId must be a Hedera account id like 0.0.1234");
  }
  if (!isSupportedHederaNetwork(config.network)) {
    throw new X402HederaConfigError(`unsupported Hedera network: ${String(config.network)}`);
  }
  return createClientHederaSigner(config.accountId, parsePrivateKey(config.privateKey), {
    network: config.network,
  });
}

export function createHederaPayerClient(config: HederaPayerClientConfig): x402Client {
  const asset = config.asset ?? HBAR_ASSET_ID;
  if (!isValidHederaAsset(asset)) {
    throw new X402HederaConfigError("asset must be 0.0.0 (HBAR) or an HTS token id");
  }
  const perPaymentCap = config.maxAmountPerPaymentAtomic ?? DEFAULT_HBAR_PER_PAYMENT_CAP_ATOMIC;
  const sessionCap = config.maxSessionAmountAtomic === undefined
    ? DEFAULT_HBAR_SESSION_CAP_ATOMIC
    : config.maxSessionAmountAtomic;
  assertAtomic(perPaymentCap, "maxAmountPerPaymentAtomic");
  if (sessionCap !== false) assertAtomic(sessionCap, "maxSessionAmountAtomic");

  const signer = createHederaPayerSigner(config);
  const client = x402Client.fromConfig({
    schemes: [
      {
        network: config.network,
        client: new ExactHederaClientScheme(signer),
      },
    ],
    spendControls: {
      maxAmountPerPayment: false,
      allowedAssets: [
        {
          network: config.network,
          asset,
          maxAmountPerPayment: perPaymentCap,
        },
      ],
    },
  });

  if (sessionCap !== false) {
    let reservedAtomic = 0n;
    const cap = BigInt(sessionCap);
    client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
      if (!/^\d+$/.test(selectedRequirements.amount)) {
        return { abort: true as const, reason: "hedera_non_atomic_amount" };
      }
      const next = reservedAtomic + BigInt(selectedRequirements.amount);
      if (next > cap) {
        return { abort: true as const, reason: "hedera_session_cap_exceeded" };
      }
      reservedAtomic = next;
    });
  }

  return client;
}

export function wrapFetchWithHederaPayment(
  fetchFn: typeof globalThis.fetch,
  payer: x402Client | HederaPayerClientConfig,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const client = "createPaymentPayload" in payer ? payer : createHederaPayerClient(payer);
  return wrapFetchWithPayment(fetchFn, client);
}
