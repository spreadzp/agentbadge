/** SLICE-234-49/50: direct completion-evidence scan contract — viem scans use
 *  typed event+args filters and decoded same-transaction logs build evidence. */
import { describe, expect, it, vi } from "vitest";
import {
  encodeAbiParameters,
  pad,
  parseAbiItem,
  toEventSelector,
  toHex,
  type AbiEvent,
  type Hex,
  type PublicClient,
} from "viem";
import { ARC_TESTNET, ERC8183_ABI } from "@agentbadge/circle-payments";

import { readRefCompletionEvidence } from "../../src/server/lib/econ-ledger/supply-chain/ref-completion";
import type { VenueNetwork } from "../../src/server/lib/venue/chain";

const JOB_COMPLETED = parseAbiItem(
  "event JobCompleted(uint256 indexed jobId, address indexed evaluator, bytes32 reason)",
);
const PAYMENT_RELEASED = parseAbiItem(
  "event PaymentReleased(uint256 indexed jobId, address indexed recipient, uint256 amount)",
);
const PLATFORM_FEE_PAID = parseAbiItem(
  "event PlatformFeePaid(uint256 indexed jobId, address indexed platformTreasury, uint256 amount)",
);
const EVALUATOR_FEE_PAID = parseAbiItem(
  "event EvaluatorFeePaid(uint256 indexed jobId, address indexed evaluator, uint256 amount)",
);

const ESCROW = "0x0049e5362736c933055e502b3cf3ba90cc0bf6a0" as `0x${string}`;
const USDC = "0x9999999999999999999999999999999999999999" as `0x${string}`;
const PROVIDER = "0x2222222222222222222222222222222222222222" as `0x${string}`;
const EVALUATOR = "0x3333333333333333333333333333333333333333" as `0x${string}`;
const TREASURY = "0x4444444444444444444444444444444444444444" as `0x${string}`;
const TX_HASH = `0x${"ab".repeat(32)}` as Hex;
const REASON = `0x${"42".repeat(32)}` as Hex;
const JOB_ID = 70n;

function net(): VenueNetwork {
  return {
    name: "testnet",
    chain: { ...ARC_TESTNET, usdc: USDC },
    agenticCommerce: ESCROW,
    reputationRegistry: "0x5555555555555555555555555555555555555555",
    identityRegistry: "0x6666666666666666666666666666666666666666",
    memo: "0x7777777777777777777777777777777777777777",
    abi: ERC8183_ABI,
    variant: "circle",
    explorerTx: (h) => `https://testnet.arcscan.app/tx/${h}`,
    explorerAddr: (a) => `https://testnet.arcscan.app/address/${a}`,
  };
}

function logFor(event: AbiEvent, indexedAddress: `0x${string}`, data: Hex, logIndex: number) {
  return {
    data,
    topics: [
      toEventSelector(event),
      pad(toHex(JOB_ID), { size: 32 }),
      pad(indexedAddress, { size: 32 }),
    ],
    transactionHash: TX_HASH,
    blockNumber: 12345n,
    logIndex,
  };
}

function uintData(amount: bigint): Hex {
  return encodeAbiParameters([{ type: "uint256" }], [amount]);
}

describe("readRefCompletionEvidence chain scan", () => {
  it("uses typed event+jobId filters and reconstructs same-transaction completion evidence", async () => {
    const calls: unknown[] = [];
    const logsByEvent = new Map<string, ReturnType<typeof logFor>[]>([
      [JOB_COMPLETED.name, [logFor(JOB_COMPLETED, EVALUATOR, REASON, 2)]],
      [PAYMENT_RELEASED.name, [logFor(PAYMENT_RELEASED, PROVIDER, uintData(9_000_000n), 3)]],
      [PLATFORM_FEE_PAID.name, [logFor(PLATFORM_FEE_PAID, TREASURY, uintData(700_000n), 4)]],
      [EVALUATOR_FEE_PAID.name, [logFor(EVALUATOR_FEE_PAID, EVALUATOR, uintData(300_000n), 5)]],
    ]);
    const client = {
      getLogs: vi.fn(async (args: { event: { name: string } }) => {
        calls.push(args);
        return logsByEvent.get(args.event.name) ?? [];
      }),
      getTransactionReceipt: vi.fn(async () => ({ status: "success" })),
    } as unknown as PublicClient;

    const result = await readRefCompletionEvidence(JOB_ID, net(), client);

    expect(result).toMatchObject({
      status: "found",
      evidence: {
        jobId: JOB_ID,
        txHash: TX_HASH,
        evaluator: EVALUATOR,
        recipient: PROVIDER,
        reason: REASON,
        paymentAmount: 9_000_000n,
        platformFeeAmount: 700_000n,
        evaluatorFeeAmount: 300_000n,
      },
    });
    expect(calls.map((c) => (c as { event: { name: string } }).event.name)).toEqual([
      "JobCompleted",
      "PaymentReleased",
      "PlatformFeePaid",
      "EvaluatorFeePaid",
    ]);
    for (const call of calls as { address: string; args: { jobId: bigint }; event: unknown }[]) {
      expect(call.address).toBe(ESCROW);
      expect(call.args).toEqual({ jobId: JOB_ID });
      expect(call).not.toHaveProperty("topics");
    }
  });
});
