/**
 * SLICE-234-49 regression: crash-window settle recovery on the real
 * ERC-8183 executor semantics. These tests intentionally exercise the
 * chain-facing executor (not InMemoryHopExecutor): an already-Completed
 * ref job normally has settledAmount=0 because the ref contract uses
 * that field only for claim settlements.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ARC_TESTNET, ERC8183_ABI } from "@agentbadge/circle-payments";

import { Erc8183HopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor";
import type { RefJob } from "../../src/server/lib/board/erc8183-ref";
import { REF_STATUS, ZERO_ADDR } from "../../src/server/lib/board/erc8183-ref";
import { deliverableHash } from "../../src/server/lib/venue/lifecycle";
import type { VenueNetwork } from "../../src/server/lib/venue/chain";

const mocks = vi.hoisted(() => ({
  readRefJob: vi.fn(),
  readRefCompletionEvidence: vi.fn(),
  sendAsAccount: vi.fn(),
  sendAsRole: vi.fn(),
}));

vi.mock("../../src/server/lib/board/erc8183-ref", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/board/erc8183-ref")>();
  return {
    ...actual,
    readRefJob: mocks.readRefJob,
  };
});

vi.mock("../../src/server/lib/econ-ledger/supply-chain/ref-completion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/econ-ledger/supply-chain/ref-completion")>();
  return {
    ...actual,
    readRefCompletionEvidence: mocks.readRefCompletionEvidence,
  };
});

vi.mock("../../src/server/lib/venue/lifecycle-sign", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/lib/venue/lifecycle-sign")>();
  return {
    ...actual,
    sendAsAccount: mocks.sendAsAccount,
    sendAsRole: mocks.sendAsRole,
  };
});

const ESCROW = "0x0049e5362736c933055e502b3cf3ba90cc0bf6a0" as `0x${string}`;
const USDC = "0x9999999999999999999999999999999999999999" as `0x${string}`;
const CLIENT = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const PROVIDER = "0x2222222222222222222222222222222222222222" as `0x${string}`;
const EVALUATOR = "0x3333333333333333333333333333333333333333" as `0x${string}`;
const TX_HASH = `0x${"ab".repeat(32)}` as `0x${string}`;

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

function completedJob(over: Partial<RefJob> = {}): RefJob {
  return {
    client: CLIENT,
    status: REF_STATUS.Completed,
    provider: PROVIDER,
    expiredAt: 999999999n,
    evaluator: EVALUATOR,
    submittedAt: 123n,
    budget: 10_000_000n,
    hook: ZERO_ADDR,
    paymentToken: USDC,
    providerAgentId: 0n,
    description: "hop",
    // Ref-contract fact under test: normal complete() does not rewrite
    // settledAmount; it remains the claim-settlement accumulator (0 here).
    settledAmount: 0n,
    payoutReceiver: ZERO_ADDR,
    ...over,
  };
}

function validEvidence(over: Record<string, unknown> = {}) {
  return {
    status: "found" as const,
    evidence: {
      jobId: 70n,
      txHash: TX_HASH,
      blockNumber: 12345n,
      logIndex: 2,
      evaluator: EVALUATOR,
      recipient: PROVIDER,
      reason: deliverableHash("hop:70:settled"),
      paymentAmount: 10_000_000n,
      platformFeeAmount: 0n,
      evaluatorFeeAmount: 0n,
      ...over,
    },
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

describe("Erc8183HopExecutor crash-window Completed recovery (SLICE-234-49)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("case A: Completed job with settledAmount=0 converges as a no-op and returns chain evidence txHash", async () => {
    mocks.readRefJob.mockResolvedValue(completedJob());
    mocks.readRefCompletionEvidence.mockResolvedValue(validEvidence());

    await expect(executor().settle("70", "10")).resolves.toEqual({ txHash: TX_HASH });
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
    expect(mocks.sendAsAccount).not.toHaveBeenCalled();
  });

  it("case B: Completed job with divergent budget fails closed and broadcasts nothing", async () => {
    mocks.readRefJob.mockResolvedValue(completedJob({ budget: 9_000_000n }));
    mocks.readRefCompletionEvidence.mockResolvedValue(validEvidence({ paymentAmount: 9_000_000n }));

    await expect(executor().settle("70", "10")).rejects.toThrow(/budget|divergent|amount/i);
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
    expect(mocks.sendAsAccount).not.toHaveBeenCalled();
  });

  it("case B attribution: foreign evaluator/reason/recipient evidence is not a success proof", async () => {
    mocks.readRefJob.mockResolvedValue(completedJob());
    mocks.readRefCompletionEvidence.mockResolvedValue(
      validEvidence({
        evaluator: "0x7777777777777777777777777777777777777777",
        reason: `0x${"00".repeat(32)}`,
        recipient: "0x8888888888888888888888888888888888888888",
      }),
    );

    await expect(executor().settle("70", "10")).rejects.toThrow(/evidence|foreign|attribution/i);
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
    expect(mocks.sendAsAccount).not.toHaveBeenCalled();
  });

  it("case C: unavailable completion evidence is typed unavailable, never DONE and never a blind resend", async () => {
    mocks.readRefJob.mockResolvedValue(completedJob());
    mocks.readRefCompletionEvidence.mockResolvedValue({
      status: "unavailable",
      detail: "rpc log scan failed",
    });

    await expect(executor().settle("70", "10")).rejects.toThrow(/completion evidence unavailable/i);
    expect(mocks.sendAsRole).not.toHaveBeenCalled();
    expect(mocks.sendAsAccount).not.toHaveBeenCalled();
  });
});
