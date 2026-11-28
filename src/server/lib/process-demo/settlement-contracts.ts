/**
 * EPIC-260 / SLICE-260-4 — acceptance & settlement contracts
 * (D-260-2 stable interfaces).
 *   EscrowAdapter    — TaskEscrow lifecycle seam (deposit → approve
 *                      → release | reclaim — the ONLY lifecycle used)
 *   VerifierAdapter  — independent-verifier seam (O8: operator-run
 *                      verifier service in v1)
 *   VerdictSigner    — signs the canonical verdict body
 * The public settlement status is a DERIVED matrix value (r2:
 * ledger-fact × on-chain receipt) — `deriveSettlementStatus` is the
 * single authority, never a freeform status write.
 */

import { z } from "zod";
import { keccak256, toBytes } from "viem";

// ─── Settlement status matrix (r2 — ledger × on-chain receipt) ────

export const SETTLEMENT_STATUSES = [
  "NOT_SETTLED",
  "PENDING",
  "PENDING_ON_CHAIN",
  "CONFIRMED",
  "INCONSISTENT",
  "UNVERIFIED",
  "RECLAIMED",
] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];

/** Chain-side receipt observation — what actually happened on-chain. */
export const RECEIPT_STATES = [
  "none",
  "pending",
  "confirmed",
  "reverted",
  "unavailable",
] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];

/** On-chain hold lifecycle fact (TaskEscrow EscrowState parity). */
export const ESCROW_STATES = [
  "none",
  "held",
  "released",
  "reclaimed",
] as const;
export type EscrowState = (typeof ESCROW_STATES)[number];

export interface SettlementFacts {
  /** Ledger side: a release was commanded (settle initiated). */
  settleInitiated: boolean;
  /** The release tx hash known to the ledger, if any. */
  releaseTxHash?: string | null;
  /** Observed on-chain hold lifecycle. */
  escrowState: string;
  /** Latest verified receipt for the release tx. */
  receipt: ReceiptState;
}

/**
 * r2 matrix — public status = f(ledger, receipt), never conflating
 * "no data" with "negative result": confirmed receipt settles first;
 * reclaimed hold → RECLAIMED; released hold the ledger never settled
 * → INCONSISTENT; initiated → PENDING/PENDING_ON_CHAIN/CONFIRMED/
 * INCONSISTENT/UNVERIFIED by receipt; else NOT_SETTLED.
 */
export function deriveSettlementStatus(f: SettlementFacts): SettlementStatus {
  // A confirmed payout receipt settles the question first — the chain
  // fact wins; a ledger that never recorded the settle is INCONSISTENT.
  if (f.receipt === "confirmed") {
    return f.settleInitiated || f.escrowState === "released"
      ? "CONFIRMED"
      : "INCONSISTENT";
  }
  if (f.escrowState === "reclaimed") return "RECLAIMED";
  // Hold released on-chain while the ledger never recorded a settle —
  // someone released outside this service: a divergence, not silence.
  if (f.escrowState === "released" && !f.settleInitiated) {
    return "INCONSISTENT";
  }
  if (!f.settleInitiated) return "NOT_SETTLED";
  switch (f.receipt) {
    case "reverted":
      return "INCONSISTENT";
    case "unavailable":
      return "UNVERIFIED";
    case "pending":
      return "PENDING_ON_CHAIN";
    default:
      // release broadcast but receipt not yet fetched, or the hold is
      // already released on-chain with receipt pending.
      return f.releaseTxHash || f.escrowState === "released"
        ? "PENDING_ON_CHAIN"
        : "PENDING";
  }
}

// ─── Obligation conditions (D-260-12 release gates) ───────────────

export const OBLIGATION_CONDITIONS = [
  "FINAL_ACCEPTANCE", // coder — task acceptance verdict landed
  "REVIEW_COMPLETED", // reviewer — review assignment concluded
] as const;
export type ObligationCondition = (typeof OBLIGATION_CONDITIONS)[number];

export const PAYABLE_ROLES = ["coder", "reviewer"] as const;
export type PayableRole = (typeof PAYABLE_ROLES)[number];

/** Deterministic bytes32 hold slot — a retried deposit hits the SAME
 *  slot, never a second escrow (replay-safe). */
export function obligationJobRef(taskId: string, role: string): string {
  return keccak256(toBytes(`pd260:${taskId}:${role}`));
}

/** Viewer correlation: all of the task's jobs share one id. */
export function taskCorrelationId(taskId: string): string {
  return `pd-task:${taskId}`;
}

/** Decimal USDC → 6-dp atomic units — no float on the money path. */
export function usdcToAtomic(amount: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(amount)) {
    throw new Error(`invalid USDC decimal: ${amount}`);
  }
  const [whole, frac = ""] = amount.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

// ─── Acceptance decision matrix (D-260-10 / r3) ───────────────────

export const REVIEWER_VERDICTS = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "MISSING",
] as const;
export type ReviewerVerdict = (typeof REVIEWER_VERDICTS)[number];

export const CI_VERDICTS = ["PASSED", "FAILED", "MISSING"] as const;
export type CiVerdict = (typeof CI_VERDICTS)[number];

export const VERIFIER_OUTCOMES = ["APPROVE", "REJECT"] as const;
export type VerifierOutcome = (typeof VERIFIER_OUTCOMES)[number];

export const VERDICT_DECISIONS = [
  "ACCEPTED",
  "REJECTED",
  "HOLD",
] as const;
export type VerdictDecision = (typeof VERDICT_DECISIONS)[number];

/**
 * r3 matrix — reviewer + CI@SHA + independent verifier. reasonCodes
 * collect EVERY applicable code (diagnosis is the point), then:
 *   CI failed on the pinned sha → REJECTED (hard technical fact);
 *   any missing/dissenting factor → HOLD (never an auto-pay);
 *   all three affirm → ACCEPTED.
 */
export function decideAcceptance(
  reviewer: ReviewerVerdict,
  ci: CiVerdict,
  verifier: VerifierOutcome,
): { decision: VerdictDecision; reasonCodes: string[] } {
  const codes: string[] = [];
  if (reviewer === "MISSING") codes.push("REVIEWER_MISSING");
  if (reviewer === "CHANGES_REQUESTED") {
    codes.push("REVIEWER_CHANGES_REQUESTED");
  }
  if (ci === "MISSING") codes.push("CI_MISSING_ON_PINNED_SHA");
  if (ci === "FAILED") codes.push("CI_FAILED_ON_PINNED_SHA");
  if (verifier === "REJECT") codes.push("VERIFIER_DISSENT");
  if (ci === "FAILED") return { decision: "REJECTED", reasonCodes: codes };
  if (codes.length > 0) return { decision: "HOLD", reasonCodes: codes };
  return { decision: "ACCEPTED", reasonCodes: ["THREE_FACTOR_APPROVED"] };
}

// ─── Adapter seams ────────────────────────────────────────────────

export interface EscrowTxRef {
  txHash: string;
}

export interface EscrowHoldView {
  state: EscrowState;
  /** Poster consent on-chain (completedAt set). */
  approved: boolean;
  /** EOA that deposited — deposit() is permissionless, so the squat
   *  check needs it (S8/C2: only OUR poster's hold resumes). */
  poster?: string;
  claimer?: string;
  amountAtomic?: string;
  /** reclaim deadline (epoch seconds, contract uint64). */
  timeoutAt?: number;
}

export interface EscrowReceiptView {
  status: "pending" | "confirmed" | "reverted";
  blockNumber?: number;
  confirmations?: number;
}

/** TaskEscrow lifecycle — deposit → approve → release | reclaim.
 *  The adapter is the ONLY writer of chain facts; the obligation row
 *  records txHash + receipts for replay recovery. */
export interface EscrowAdapter {
  deposit(input: {
    jobRef: string;
    claimer: string;
    amountAtomic: string;
  }): Promise<EscrowTxRef>;
  approveRelease(input: { jobRef: string }): Promise<EscrowTxRef>;
  release(input: { jobRef: string }): Promise<EscrowTxRef>;
  reclaim(input: { jobRef: string }): Promise<EscrowTxRef>;
  /** Read the on-chain hold — reconcile/resume reads this first. */
  hold(jobRef: string): Promise<EscrowHoldView>;
  /** Fetch a tx receipt — null = rpc unavailable (UNVERIFIED,
   *  never conflated with "failed"). */
  receipt(txHash: string): Promise<EscrowReceiptView | null>;
  /** Chain id the adapter writes to — recorded on receipts. */
  chainId(): string;
  /** The EOA this adapter deposits/approves from — the only poster
   *  whose hold fundTask may adopt (S8/C2). */
  posterAddress(): string | null;
}

export interface VerifierCheckInput {
  taskId: string;
  executionId: string;
  snapshotId: string;
  iteration: number;
  repositoryId: number;
  prNumber: number;
  headSha: string;
  reviewerVerdict: ReviewerVerdict;
  reviewerEvidenceId: string | null;
  ciVerdict: CiVerdict;
  ciEvidenceId: string | null;
  /** Bound evidence ids the verifier must acknowledge seeing. */
  evidenceIds: string[];
}

export interface VerifierCheckResult {
  outcome: VerifierOutcome;
  /** Verifier-signed verdict body (O8 — signed AcceptanceVerdict). */
  signature?: string;
  signer?: string;
  notes?: string;
}

/** Independent-verifier seam (O8): the verifier examines evidence
 *  presence/consistency — it does NOT re-trust the reviewer/CI
 *  claims, it confirms the artifacts exist and match the pin. */
export interface VerifierAdapter {
  verify(input: VerifierCheckInput): Promise<VerifierCheckResult>;
}

/** Signs the canonical verdict body — same seam family as the
 *  settlement receipt signer (ARC_RECEIPT_SIGNER_KEY). */
export interface VerdictSigner {
  address: string;
  sign(canonicalBody: string): Promise<string>;
}

// ─── API input schemas ────────────────────────────────────────────

export const fundTaskInputSchema = z.object({
  /** Per-role funding. Absent → defaults from the latest TaskEstimate
   *  `roleBudgets` (D-260-15); no estimate → ESTIMATE_REQUIRED.
   *  Verifier is never payable (D-260-12). */
  obligations: z
    .array(
      z.object({
        role: z.enum(PAYABLE_ROLES),
        amount: z
          .string()
          .regex(/^\d+(\.\d{1,6})?$/, "decimal USDC string"),
      }),
    )
    .min(1)
    .max(4)
    .optional(),
  /** Escrow is USDC-denominated — no other currency is honest. */
  currency: z.literal("USDC").default("USDC"),
});
export type FundTaskInput = z.infer<typeof fundTaskInputSchema>;

export const submitVerdictInputSchema = z.object({
  /** Optional operator note recorded on the verdict row. */
  notes: z.string().max(2000).optional(),
  /** Idempotent replay key — same key returns the original verdict. */
  idempotencyKey: z.string().min(8).max(128).optional(),
});
export type SubmitVerdictInput = z.infer<typeof submitVerdictInputSchema>;

// ─── Ledger seq for settlement emits ──────────────────────────────

/** `pay` events emitted at obligation CONFIRMED. Deterministic per
 *  execution — one settle per obligation, so replay/redelivery
 *  recomputes the same `ev:process_demo:{execId}:99000` key and the
 *  ledger dedupes (a second confirmed settle is the same fact). */
export const PAY_SETTLE_SEQ = 99000;
