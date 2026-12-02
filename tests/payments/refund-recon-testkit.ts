/** SLICE-282-4: shared fixtures for the refund recon/enrichment
 *  suites — split under the 5k-token cap. TwA encoder, recon insert,
 *  injectable chain deps. */
import { encodeFunctionData, parseAbi } from "viem";

import type { RefundRecordInsert } from "@agentbadge/database";
import type { EnrichmentChainDeps } from "../../src/server/lib/refund-enrichment";

export const PAYER = "0x2222222222222222222222222222222222222222";
export const PAYTO = "0x9999999999999999999999999999999999999999";
export const USDC = "0x3600000000000000000000000000000000000000";
export const NETWORK = "eip155:5042002";
export const TX = `0x${"aa".repeat(32)}`;
export const AUTH_NONCE = `0x${"bb".repeat(32)}`;

const TWA_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

export const twaInput = (args: {
  from?: string;
  to?: string;
  value?: bigint;
  nonce?: string;
}) =>
  encodeFunctionData({
    abi: TWA_ABI,
    functionName: "transferWithAuthorization",
    args: [
      (args.from ?? PAYER) as `0x${string}`,
      (args.to ?? PAYTO) as `0x${string}`,
      args.value ?? 1_000_000n,
      0n,
      9_999_999_999n,
      (args.nonce ?? AUTH_NONCE) as `0x${string}`,
      27,
      `0x${"11".repeat(32)}`,
      `0x${"22".repeat(32)}`,
    ],
  });

export function reconInsert(over: Partial<RefundRecordInsert> = {}): RefundRecordInsert {
  return {
    network: NETWORK,
    payer: PAYER,
    nonce: AUTH_NONCE,
    reason: "receipt-pull recon",
    source: "receipt_pull",
    ...over,
  };
}

export function chainDeps(over: Partial<EnrichmentChainDeps> = {}): EnrichmentChainDeps {
  return {
    usdcAddress: USDC,
    payTo: PAYTO,
    getTransaction: async () => null,
    getReceiptStatus: async () => "success",
    getAuthUsedLogs: async () => [],
    ...over,
  };
}
