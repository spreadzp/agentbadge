/**
 * SLICE-234-49/50: chain-derived completion evidence for the vendored
 * ERC-8183 ref variant. `settledAmount` is claim-settlement accounting,
 * not a completion marker, so Completed-job recovery must verify the
 * canonical completion event set instead of comparing that field to the
 * hop amount.
 *
 * Evidence boundary: a `found` result proves the settlement/fee transfer
 * facts emitted by the escrow contract in one successful transaction. It
 * does not prove semantic usefulness or correctness of the delivery.
 */
import {
  decodeEventLog,
  parseAbiItem,
  type Hex,
  type PublicClient,
} from "viem";

import { ZERO_ADDR, type RefJob } from "../../board/erc8183-ref";
import { publicClient, type VenueNetwork } from "../../venue/chain";
import { deliverableHash } from "../../venue/lifecycle";
import {
  ShipmentEvidenceUnavailableError,
  ShipmentOrderError,
  usdcMicros,
} from "./state";

const JOB_COMPLETED_EVENT = parseAbiItem(
  "event JobCompleted(uint256 indexed jobId, address indexed evaluator, bytes32 reason)",
);
const PAYMENT_RELEASED_EVENT = parseAbiItem(
  "event PaymentReleased(uint256 indexed jobId, address indexed recipient, uint256 amount)",
);
const PLATFORM_FEE_PAID_EVENT = parseAbiItem(
  "event PlatformFeePaid(uint256 indexed jobId, address indexed platformTreasury, uint256 amount)",
);
const EVALUATOR_FEE_PAID_EVENT = parseAbiItem(
  "event EvaluatorFeePaid(uint256 indexed jobId, address indexed evaluator, uint256 amount)",
);
const COMPLETION_ABI = [
  JOB_COMPLETED_EVENT,
  PAYMENT_RELEASED_EVENT,
  PLATFORM_FEE_PAID_EVENT,
  EVALUATOR_FEE_PAID_EVENT,
];

export interface RefCompletionEvidence {
  jobId: bigint;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  evaluator: `0x${string}`;
  recipient: `0x${string}`;
  reason: Hex;
  paymentAmount: bigint;
  platformFeeAmount: bigint;
  evaluatorFeeAmount: bigint;
}

export type RefCompletionEvidenceResult =
  | { status: "found"; evidence: RefCompletionEvidence }
  | { status: "not-found" }
  | { status: "incomplete"; detail: string }
  | { status: "conflicting"; detail: string }
  | { status: "unavailable"; detail: string };

interface DecodedLog {
  eventName: string;
  args: Record<string, unknown>;
  transactionHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}

const detail = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * Scan canonical logs for one successful completion transaction. Reverted
 * transactions do not count: their logs are absent from canonical chain
 * data, and the successful receipt check below refuses inconsistent node
 * responses rather than treating them as proof.
 */
export async function readRefCompletionEvidence(
  jobId: bigint,
  net: VenueNetwork,
  client?: PublicClient,
): Promise<RefCompletionEvidenceResult> {
  const pub = client ?? publicClient(net);
  // viem's typed getLogs API does not accept hand-built topics. Query each
  // completion event with its indexed jobId filter instead; multiple-event
  // scans cannot carry indexed args in viem (Context7 /wevm/viem getLogs).
  type RawLog = {
    data: Hex;
    topics: readonly Hex[];
    transactionHash: Hex | null;
    blockNumber: bigint | null;
    logIndex: number | null;
  };
  let logs: RawLog[];
  try {
    const scan = {
      address: net.agenticCommerce,
      args: { jobId },
      fromBlock: 0n,
      toBlock: "latest" as const,
    };
    const [completed, payments, platformFees, evaluatorFees] = await Promise.all([
      pub.getLogs({ ...scan, event: JOB_COMPLETED_EVENT }),
      pub.getLogs({ ...scan, event: PAYMENT_RELEASED_EVENT }),
      pub.getLogs({ ...scan, event: PLATFORM_FEE_PAID_EVENT }),
      pub.getLogs({ ...scan, event: EVALUATOR_FEE_PAID_EVENT }),
    ]);
    logs = [...completed, ...payments, ...platformFees, ...evaluatorFees] as unknown as RawLog[];
  } catch (err) {
    return { status: "unavailable", detail: `log scan failed: ${detail(err)}` };
  }

  const decoded: DecodedLog[] = [];
  for (const log of logs) {
    try {
      const ev = decodeEventLog({
        abi: COMPLETION_ABI,
        data: log.data,
        topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
      });
      if (
        log.transactionHash &&
        log.blockNumber !== null &&
        log.logIndex !== null &&
        ["JobCompleted", "PaymentReleased", "PlatformFeePaid", "EvaluatorFeePaid"].includes(ev.eventName)
      ) {
        decoded.push({
          eventName: ev.eventName,
          args: ev.args as Record<string, unknown>,
          transactionHash: log.transactionHash,
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
        });
      }
    } catch {
      // Other job-scoped events are irrelevant to completion evidence.
    }
  }

  const completions = decoded.filter((l) => l.eventName === "JobCompleted");
  if (completions.length === 0) return { status: "not-found" };
  const completionTxs = new Set(completions.map((l) => l.transactionHash));
  if (completions.length !== 1 || completionTxs.size !== 1) {
    return {
      status: "conflicting",
      detail: `${completions.length} JobCompleted logs for job ${jobId}`,
    };
  }

  const completion = completions[0]!;
  const sameTx = decoded.filter((l) => l.transactionHash === completion.transactionHash);
  const payments = sameTx.filter((l) => l.eventName === "PaymentReleased");
  const platformFees = sameTx.filter((l) => l.eventName === "PlatformFeePaid");
  const evaluatorFees = sameTx.filter((l) => l.eventName === "EvaluatorFeePaid");
  if (payments.length !== 1) {
    return {
      status: "incomplete",
      detail: `completion tx ${completion.transactionHash} has ${payments.length} PaymentReleased logs`,
    };
  }
  if (platformFees.length > 1 || evaluatorFees.length > 1) {
    return {
      status: "conflicting",
      detail: `completion tx ${completion.transactionHash} has duplicate fee logs`,
    };
  }

  try {
    const receipt = await pub.getTransactionReceipt({ hash: completion.transactionHash });
    if (receipt.status !== "success") {
      return {
        status: "incomplete",
        detail: `completion tx ${completion.transactionHash} receipt is ${receipt.status}`,
      };
    }
  } catch (err) {
    return { status: "unavailable", detail: `receipt read failed: ${detail(err)}` };
  }

  const payment = payments[0]!;
  return {
    status: "found",
    evidence: {
      jobId,
      txHash: completion.transactionHash,
      blockNumber: completion.blockNumber,
      logIndex: completion.logIndex,
      evaluator: completion.args.evaluator as `0x${string}`,
      recipient: payment.args.recipient as `0x${string}`,
      reason: completion.args.reason as Hex,
      paymentAmount: payment.args.amount as bigint,
      platformFeeAmount: (platformFees[0]?.args.amount as bigint | undefined) ?? 0n,
      evaluatorFeeAmount: (evaluatorFees[0]?.args.amount as bigint | undefined) ?? 0n,
    },
  };
}

const sameAddr = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Validate evidence against the exact supply-chain settle expectation.
 * Returns null only for an attributable full-budget completion by the
 * configured evaluator paying the job's configured recipient. Otherwise
 * the caller must fail closed/reconcile rather than treat it as a no-op.
 */
export function validateRefCompletionEvidence(args: {
  job: RefJob;
  evidence: RefCompletionEvidence;
  amountAtomic: bigint;
  usdcToken: `0x${string}`;
  evaluator: `0x${string}`;
  expectedReason: Hex;
}): string | null {
  const { job, evidence, amountAtomic, usdcToken, evaluator, expectedReason } = args;
  if (!sameAddr(job.paymentToken, usdcToken)) {
    return `payment token ${job.paymentToken} ≠ expected ${usdcToken}`;
  }
  if (job.budget !== amountAtomic) {
    return `onchain budget ${job.budget} ≠ settle amount ${amountAtomic}`;
  }
  if (job.settledAmount !== 0n) {
    return `claim-settlement accumulator ${job.settledAmount} is nonzero`;
  }
  if (!sameAddr(job.evaluator, evaluator) || !sameAddr(evidence.evaluator, evaluator)) {
    return `foreign evaluator evidence (${evidence.evaluator})`;
  }
  if (evidence.reason.toLowerCase() !== expectedReason.toLowerCase()) {
    return `foreign completion reason ${evidence.reason}`;
  }
  const expectedRecipient = job.payoutReceiver === ZERO_ADDR ? job.provider : job.payoutReceiver;
  if (!sameAddr(evidence.recipient, expectedRecipient)) {
    return `payment recipient ${evidence.recipient} ≠ expected ${expectedRecipient}`;
  }
  const gross = evidence.paymentAmount + evidence.platformFeeAmount + evidence.evaluatorFeeAmount;
  if (gross !== amountAtomic) {
    return `payment evidence gross ${gross} ≠ settle amount ${amountAtomic}`;
  }
  return null;
}

/**
 * Completed-job recovery predicate used by the chain executor. Throws
 * typed domain errors unless the chain evidence proves this exact settle;
 * returns the original successful completion txHash on a proven no-op.
 */
export async function recoverCompletedRefSettle(args: {
  jobId: string;
  amountUsdc: string;
  job: RefJob;
  net: VenueNetwork;
  usdcToken: `0x${string}`;
  evaluator: `0x${string}`;
  evidenceReader?: typeof readRefCompletionEvidence;
}): Promise<{ txHash: Hex }> {
  const amountAtomic = usdcMicros(args.amountUsdc);
  if (args.job.budget !== amountAtomic) {
    throw new ShipmentOrderError(
      `job ${args.jobId} divergent Completed budget ${args.job.budget} ≠ settle amount ${amountAtomic}`,
    );
  }
  const evidenceResult = await (args.evidenceReader ?? readRefCompletionEvidence)(
    BigInt(args.jobId),
    args.net,
  );
  if (evidenceResult.status === "unavailable") {
    throw new ShipmentEvidenceUnavailableError(
      `completion evidence unavailable for job ${args.jobId}: ${evidenceResult.detail}`,
    );
  }
  if (evidenceResult.status !== "found") {
    throw new ShipmentOrderError(
      `job ${args.jobId} completion evidence ${evidenceResult.status}` +
      ("detail" in evidenceResult ? `: ${evidenceResult.detail}` : ""),
    );
  }
  const mismatch = validateRefCompletionEvidence({
    job: args.job,
    evidence: evidenceResult.evidence,
    amountAtomic,
    usdcToken: args.usdcToken,
    evaluator: args.evaluator,
    expectedReason: deliverableHash(`hop:${args.jobId}:settled`),
  });
  if (mismatch) {
    throw new ShipmentOrderError(
      `job ${args.jobId} completion evidence divergent/foreign: ${mismatch}`,
    );
  }
  return { txHash: evidenceResult.evidence.txHash };
}
