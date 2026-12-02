/**
 * SLICE-282-3: chain probes for the receipt-pull fallback branch.
 * Injectable — production binds the venue network client, tests mock.
 *
 * Probes (flow steps 8-9):
 *  - authorizationState(payer, nonce) — USDC view: the authoritative
 *    "was this auth consumed" bit; RPC down → "unavailable" → 503.
 *  - tx receipt + decoded transferWithAuthorization — the chain-USED
 *    recon path resolves amount from on-chain evidence (never from
 *    the client's tx hint alone — C15).
 */
import {
  createPublicClient,
  decodeFunctionData,
  http,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type PublicClient,
} from "viem";

/** D-282-CN-6: only authoritative not-found collapses to null/absence.
 *  Transport/RPC errors propagate — the route types them UNAVAILABLE
 *  (503), never authoritative not_found. */
const isNotFound = (err: unknown) =>
  err instanceof TransactionNotFoundError ||
  err instanceof TransactionReceiptNotFoundError;

/** Same view call the indexer uses — `authorizationState(address,bytes32)`. */
const AUTH_STATE_ABI = [
  {
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

const TWA_ABI = [
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;

export type AuthState = "used" | "unused" | "unavailable";

export interface ReceiptPullChain {
  /** USDC.authorizationState(payer, nonce). */
  authorizationState(
    payer: `0x${string}`,
    nonce: `0x${string}`,
  ): Promise<AuthState>;
  /** Decoded TwA evidence for a settlement tx, or null. */
  settlementEvidence(txHash: `0x${string}`): Promise<{
    authorizer: `0x${string}`;
    amountAtomic: bigint;
    to: `0x${string}`;
    nonce: `0x${string}`;
  } | null>;
  /** tx receipt status ("success"|"reverted") or null when unknown. */
  receiptStatus(txHash: `0x${string}`): Promise<string | null>;
}

export function createViemReceiptChain(args: {
  client?: PublicClient;
  rpcUrl?: string;
  usdc: `0x${string}`;
}): ReceiptPullChain {
  const client =
    args.client ??
    createPublicClient({ transport: http(args.rpcUrl) });
  return {
    async authorizationState(payer, nonce) {
      try {
        const used = await client.readContract({
          address: args.usdc,
          abi: AUTH_STATE_ABI,
          functionName: "authorizationState",
          args: [payer, nonce],
        });
        return used ? "used" : "unused";
      } catch {
        return "unavailable";
      }
    },
    async settlementEvidence(txHash) {
      let tx;
      try {
        tx = await client.getTransaction({ hash: txHash });
      } catch (err) {
        if (isNotFound(err)) return null; // authoritative absence
        throw err; // transport/RPC — UNAVAILABLE, never absence
      }
      // Wrong target / undecodable input = not a TwA payment shape —
      // legitimate negative evidence for THIS payment, stays null.
      if (!tx.to || tx.to.toLowerCase() !== args.usdc.toLowerCase())
        return null;
      try {
        const decoded = decodeFunctionData({
          abi: TWA_ABI,
          data: tx.input,
        });
        if (decoded.functionName !== "transferWithAuthorization")
          return null;
        const [authorizer, to, value, , , nonce] = decoded.args as readonly [
          `0x${string}`,
          `0x${string}`,
          bigint,
          bigint,
          bigint,
          `0x${string}`,
          ...unknown[],
        ];
        return { authorizer, amountAtomic: value, to, nonce };
      } catch {
        return null;
      }
    },
    async receiptStatus(txHash) {
      try {
        const r = await client.getTransactionReceipt({ hash: txHash });
        return r?.status ?? null;
      } catch (err) {
        if (isNotFound(err)) return null; // pending/unmined — transient
        throw err;
      }
    },
  };
}

const IS_VALID_SIGNATURE_ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
] as const;

const ERC1271_MAGIC = "0x1626ba7e";

/** Contract-wallet probes (ERC-1271) for the auth layer. */
export function createViemAuthChain(args: {
  client?: PublicClient;
  rpcUrl?: string;
}): import("./auth.js").ReceiptAuthChain {
  const client =
    args.client ?? createPublicClient({ transport: http(args.rpcUrl) });
  return {
    async getCode(address) {
      return (await client.getCode({ address })) ?? null;
    },
    async isValidSignature(address, digest, signature) {
      try {
        const r = await client.readContract({
          address,
          abi: IS_VALID_SIGNATURE_ABI,
          functionName: "isValidSignature",
          args: [digest, signature],
        });
        return r === ERC1271_MAGIC;
      } catch {
        return false;
      }
    },
  };
}

export const RECEIPT_PULL_TWA_ABI = TWA_ABI;
