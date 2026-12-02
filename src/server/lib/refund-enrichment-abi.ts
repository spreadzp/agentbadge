/** SLICE-282-4: transferWithAuthorization ABI shapes + decoder for
 *  refund enrichment — split from refund-enrichment.ts (300-line cap). */
import { decodeFunctionData, parseAbiItem } from "viem";

export const AUTH_USED_EVENT = parseAbiItem(
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
);

const TWA_ARGS = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
] as const;

/** (v,r,s) variant 0xe3ee160e + bytes-signature variant 0xcf092995 —
 *  contract wallets sign TwA through the second form. */
const TWA_ABI = [
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      ...TWA_ARGS,
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [...TWA_ARGS, { name: "signature", type: "bytes" }],
    outputs: [],
  },
] as const;

/** Decode either TwA signature variant; null when the input isn't TwA. */
export function decodeTwa(
  input: string,
): { from: string; to: string; value: bigint; nonce: string } | null {
  try {
    const d = decodeFunctionData({ abi: TWA_ABI, data: input as `0x${string}` });
    const [from, to, value, , , nonce] = d.args as unknown as [
      string, string, bigint, bigint, bigint, string, ...unknown[],
    ];
    return { from, to, value, nonce };
  } catch {
    return null;
  }
}
