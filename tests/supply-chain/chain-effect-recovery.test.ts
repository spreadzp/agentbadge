/**
 * SLICE-234-51 regression crash matrix: pre-broadcast chain-effect
 * intents and fail-closed recovery on the ERC-8183 executor boundary.
 *
 * Matrix legs:
 *  - crash BEFORE broadcast (intent durable or not) → send aborts /
 *    legacy passthrough when no recorder is wired;
 *  - crash AFTER broadcast before receipt (receipt unreadable/missing)
 *    → typed ShipmentEvidenceUnavailableError, never blind resubmit;
 *  - crash after MINED SUCCESS before ledger append → fail-closed
 *    reconcile signal, no second complete();
 *  - MINED REVERT → original effect proven non-committed, resubmit
 *    is allowed;
 *  - negative control: unrelated intents (other action/job/op/chain)
 *    never block a legitimate first attempt.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keccak256 } from "viem";
import { ARC_TESTNET, ERC8183_ABI } from "@agentbadge/circle-payments";

import {
  assertNoUnresolvedIntent,
  chainEffectRecovery,
  intentFromBroadcast,
  parseChainEffectIntents,
  recordIntentBeforeBroadcast,
  type ChainEffectIntent,
} from "../../src/server/lib/econ-ledger/supply-chain/chain-effect";
import { Erc8183HopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor";
import { ShipmentEvidenceUnavailableError } from "../../src/server/lib/econ-ledger/supply-chain/state";
import type { RefJob } from "../../src/server/lib/board/erc8183-ref";
import { REF_STATUS, ZERO_ADDR } from "../../src/server/lib/board/erc8183-ref";
import type { VenueNetwork } from "../../src/server/lib/venue/chain";

const mocks = vi.hoisted(() => ({
  readRefJob: vi.fn(),
  sendAsAccount: vi.fn(),
  sendAsRole: vi.fn(),
  getTransactionReceipt: vi.fn(),
}));

vi.mock("../../src/server/lib/board/erc8183-ref", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/board/erc8183-ref")>();
  return { ...actual, readRefJob: mocks.readRefJob };
});

vi.mock("../../src/server/lib/venue/lifecycle-sign", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/venue/lifecycle-sign")>();
  return {
    ...actual,
    sendAsAccount: mocks.sendAsAccount,
    sendAsRole: mocks.sendAsRole,
  };
});

vi.mock("../../src/server/lib/venue/chain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/venue/chain")>();
  return {
    ...actual,
    publicClient: () => ({
      getTransactionReceipt: mocks.getTransactionReceipt,
    }),
  };
});

const ESCROW = "0x0049e5362736c933055e502b3cf3ba90cc0bf6a0" as `0x${string}`;
const USDC = "0x9999999999999999999999999999999999999999" as `0x${string}`;
const CLIENT = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const PROVIDER = "0x2222222222222222222222222222222222222222" as `0x${string}`;
const EVALUATOR = "0x3333333333333333333333333333333333333333" as `0x${string}`;
const SENDER = "0x4444444444444444444444444444444444444444" as `0x${string}`;
const TX_A = `0x${"aa".repeat(32)}` as `0x${string}`;
const TX_B = `0x${"bb".repeat(32)}` as `0x${string}`;
const DIGEST = `0x${"cc".repeat(32)}` as `0x${string}`;

function net(): VenueNetwork {
  return {
    name: "testnet",
    chain: { ...ARC_TESTNET, usdc: USDC },
    agenticCommerce: ESCROW,
    reputationRegistry: "0x4444444444444444444444444444444444444444",
    identityRegistry: "0x5555555555555555555555555555555555555555",
    memo: "0x6666666666666666666666666666666666666666",
    abi: ERC8183_ABI,
    variant: "circle",
    explorerTx: (h) => `https://testnet.arcscan.app/tx/${h}`,
    explorerAddr: (a) => `https://testnet.arcscan.app/address/${a}`,
  };
}

function submittedJob(over: Partial<RefJob> = {}): RefJob {
  return {
    client: CLIENT,
    status: REF_STATUS.Submitted,
    provider: PROVIDER,
    expiredAt: 999999999n,
    evaluator: EVALUATOR,
    submittedAt: 123n,
    budget: 10_000_000n,
    hook: ZERO_ADDR,
    paymentToken: USDC,
    providerAgentId: 0n,
    description: "hop",
    settledAmount: 0n,
    payoutReceiver: ZERO_ADDR,
    ...over,
  };
}

function intent(over: Partial<ChainEffectIntent> = {}): ChainEffectIntent {
  return {
    operationKey: "pid:step",
    jobId: "70",
    action: "complete",
    signedTxHash: TX_A,
    sender: SENDER,
    chainId: ARC_TESTNET.chainId,
    payloadDigest: DIGEST,
    recordedAt: new Date().toISOString(),
    ...over,
  };
}

function executor() {
  return new Erc8183HopExecutor(
    net(),
    USDC,
    "https://rpc.blockdaemon.testnet.arc.io",
    EVALUATOR,
  );
}

const stubClient = () =>
  ({ getTransactionReceipt: mocks.getTransactionReceipt }) as never;

describe("parseChainEffectIntents schema validation", () => {
  it("keeps well-formed entries and drops malformed ones", () => {
    const valid = intent();
    const parsed = parseChainEffectIntents([
      valid,
      { ...valid, signedTxHash: "not-a-hash" },
      { ...valid, action: "refund" },
      { ...valid, sender: "0x123" },
      { ...valid, payloadDigest: undefined },
      { ...valid, chainId: "5042002" },
      null,
      "garbage",
      42,
    ]);
    expect(parsed).toEqual([valid]);
  });

  it("undefined input yields an empty list", () => {
    expect(parseChainEffectIntents(undefined)).toEqual([]);
  });
});

describe("intentFromBroadcast", () => {
  it("captures hash/sender/chain and digests the calldata payload", () => {
    const data = `0x${"ab".repeat(4)}` as `0x${string}`;
    const i = intentFromBroadcast({
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: 5042002,
      broadcast: { hash: TX_A, sender: SENDER, to: ESCROW, data, nonce: 7 },
    });
    expect(i.signedTxHash).toBe(TX_A);
    expect(i.sender).toBe(SENDER);
    expect(i.nonce).toBe(7);
    expect(i.payloadDigest).toBe(keccak256(data));
  });
});

describe("recordIntentBeforeBroadcast — crash BEFORE broadcast leg", () => {
  const broadcast = {
    hash: TX_A,
    sender: SENDER,
    to: ESCROW,
    data: `0x${"ab".repeat(4)}` as `0x${string}`,
  };

  it("absent recorder → legacy passthrough, hook is a no-op", async () => {
    const hook = recordIntentBeforeBroadcast({
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: 5042002,
    });
    await expect(hook(broadcast)).resolves.toBeUndefined();
  });

  it("durable record (true) → broadcast may proceed", async () => {
    const record = vi.fn().mockResolvedValue(true);
    const hook = recordIntentBeforeBroadcast({
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: 5042002,
      record,
    });
    await expect(hook(broadcast)).resolves.toBeUndefined();
    expect(record).toHaveBeenCalledOnce();
    const recorded = record.mock.calls[0]![0];
    expect(parseChainEffectIntents([recorded])).toHaveLength(1);
  });

  it("record not durable (false) → broadcast REFUSED with typed error", async () => {
    const record = vi.fn().mockResolvedValue(false);
    const hook = recordIntentBeforeBroadcast({
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: 5042002,
      record,
    });
    await expect(hook(broadcast)).rejects.toBeInstanceOf(ShipmentEvidenceUnavailableError);
    await expect(hook(broadcast)).rejects.toThrow(/not durable|refused/);
  });
});

describe("assertNoUnresolvedIntent — crash matrix core", () => {
  beforeEach(() => vi.clearAllMocks());

  it("no intents → pass, chain never queried", async () => {
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).resolves.toBeUndefined();
    expect(mocks.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it("crash after broadcast before receipt: receipt unreadable → typed unavailable, NOT silent resubmit", async () => {
    mocks.getTransactionReceipt.mockRejectedValue(new Error("not found"));
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [intent()],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).rejects.toBeInstanceOf(ShipmentEvidenceUnavailableError);
  });

  it("dropped/replaced: missing receipt stays typed unknown (no success, no clean failure)", async () => {
    mocks.getTransactionReceipt.mockRejectedValue(
      Object.assign(new Error("TransactionReceiptNotFoundError"), { name: "TransactionReceiptNotFoundError" }),
    );
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [intent()],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).rejects.toThrow(/unresolved|cannot be distinguished/);
  });

  it("mined success before ledger append → fail-closed reconcile, never a second complete", async () => {
    mocks.getTransactionReceipt.mockResolvedValue({ status: "success" });
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [intent()],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).rejects.toThrow(/mined successfully|reconcile/);
  });

  it("mined REVERT → original effect proven non-committed, resubmit allowed", async () => {
    mocks.getTransactionReceipt.mockResolvedValue({ status: "reverted" });
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [intent()],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).resolves.toBeUndefined();
  });

  it("negative control: intents for other actions/jobs/operations/chains are ignored", async () => {
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [
        intent({ action: "submit" }),
        intent({ jobId: "71" }),
        intent({ operationKey: "other:op" }),
        intent({ chainId: 999999 }),
      ],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).resolves.toBeUndefined();
    expect(mocks.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it("only the LATEST matching intent decides (older reverted intent does not mask a newer pending one)", async () => {
    mocks.getTransactionReceipt.mockRejectedValue(new Error("not found"));
    await expect(assertNoUnresolvedIntent({
      client: stubClient(),
      intents: [intent({ signedTxHash: TX_A }), intent({ signedTxHash: TX_B })],
      operationKey: "pid:step",
      jobId: "70",
      action: "complete",
      chainId: ARC_TESTNET.chainId,
    })).rejects.toBeInstanceOf(ShipmentEvidenceUnavailableError);
    expect(mocks.getTransactionReceipt).toHaveBeenCalledWith({ hash: TX_B });
  });
});

describe("chainEffectRecovery defaults", () => {
  it("falls back to job:<id> operation identity without a kernel key", () => {
    const r = chainEffectRecovery(undefined, "70", 5042002);
    expect(r.operationKey).toBe("job:70");
    expect(r.intents).toEqual([]);
    expect(r).not.toHaveProperty("record");
  });

  it("prefers the kernel idempotency key and parses carried intents", () => {
    const r = chainEffectRecovery(
      { idempotencyKey: "pid:step", intents: [intent(), { garbage: true }] },
      "70",
      5042002,
    );
    expect(r.operationKey).toBe("pid:step");
    expect(r.intents).toHaveLength(1);
  });
});

describe("Erc8183HopExecutor settle — recovery wiring end-to-end", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readRefJob.mockResolvedValue(submittedJob());
    mocks.sendAsRole.mockResolvedValue([TX_B]);
  });

  const settleOpts = (intents: unknown[], record?: (i: unknown) => Promise<boolean>) => ({
    idempotencyKey: "pid:step",
    intents,
    ...(record ? { record } : {}),
  });

  it("first attempt: no intents → complete broadcasts, beforeBroadcast hook is wired through", async () => {
    const record = vi.fn().mockResolvedValue(true);
    await expect(executor().settle("70", "10", settleOpts([], record))).resolves.toEqual({ txHash: TX_B });
    expect(mocks.sendAsRole).toHaveBeenCalledOnce();
    const opts = mocks.sendAsRole.mock.calls[0]![3];
    expect(typeof opts?.beforeBroadcast).toBe("function");
    // The hook actually records pre-broadcast facts.
    await opts.beforeBroadcast({
      hash: TX_B,
      sender: SENDER,
      to: ESCROW,
      data: `0x${"ab".repeat(4)}`,
    });
    expect(record).toHaveBeenCalledOnce();
  });

  it("crash after broadcast before receipt: existing pending intent → NO blind resubmit", async () => {
    mocks.getTransactionReceipt.mockRejectedValue(new Error("not found"));
    await expect(
      executor().settle("70", "10", settleOpts([intent()])),
    ).rejects.toBeInstanceOf(ShipmentEvidenceUnavailableError);
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
    expect(mocks.sendAsAccount).not.toHaveBeenCalled();
  });

  it("mined success before ledger append: fail-closed, no duplicate complete broadcast", async () => {
    mocks.getTransactionReceipt.mockResolvedValue({ status: "success" });
    await expect(
      executor().settle("70", "10", settleOpts([intent()])),
    ).rejects.toThrow(/reconcile|mined successfully/);
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
  });

  it("mined revert: retry signs a fresh intent and broadcasts", async () => {
    mocks.getTransactionReceipt.mockResolvedValue({ status: "reverted" });
    const record = vi.fn().mockResolvedValue(true);
    await expect(
      executor().settle("70", "10", settleOpts([intent()], record)),
    ).resolves.toEqual({ txHash: TX_B });
    expect(mocks.sendAsRole).toHaveBeenCalledOnce();
  });

  it("unavailable chain read → typed unknown, never DONE and never silent resubmission", async () => {
    mocks.getTransactionReceipt.mockRejectedValue(new Error("rpc timeout"));
    await expect(
      executor().settle("70", "10", settleOpts([intent()])),
    ).rejects.toBeInstanceOf(ShipmentEvidenceUnavailableError);
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
  });

  it("legacy caller without recovery context keeps old behavior (no chain receipt lookup)", async () => {
    await expect(executor().settle("70", "10")).resolves.toEqual({ txHash: TX_B });
    expect(mocks.getTransactionReceipt).not.toHaveBeenCalled();
    expect(mocks.sendAsRole).toHaveBeenCalledOnce();
    const opts = mocks.sendAsRole.mock.calls[0]![3];
    // Hook exists but is a no-op without a recorder.
    await expect(opts.beforeBroadcast({
      hash: TX_B, sender: SENDER, to: ESCROW, data: "0x00",
    })).resolves.toBeUndefined();
  });
});
