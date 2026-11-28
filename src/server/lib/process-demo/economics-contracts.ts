/**
 * EPIC-260 / SLICE-260-5 — economic model + resource metering
 * contracts (D-260-2 stable interfaces).
 *
 * Three economies stay SEPARATE (D-260-16) — this file is shared
 * vocabulary, never a merged metric:
 *   payment    — TaskEstimate (versioned, insert-only) vs the S4
 *                escrow obligations; actualPaid derives ONLY from
 *                confirmed payments, never from tokens
 *   resource   — SliceEstimate (tokens) vs ExecutionUsage facts;
 *                token categories never collapse (G35/G36)
 *   performance— rework iterations vs the included budget
 *
 * Money is a decimal string everywhere — converted to 6-dp atomic
 * bigint for arithmetic, never a JS float on the money path.
 */

import { z } from "zod";
import { usdcToAtomic } from "./settlement-contracts";

// ─── Decimal money helpers ────────────────────────────────────────

export const usdcDecimalSchema = z
  .string()
  .regex(/^\d+(\.\d{1,6})?$/, "decimal string, ≤6 dp");

/** atomic (6-dp) → canonical decimal string ("0.5" not "0.500000"). */
export function atomicToUsdc(atomic: bigint): string {
  const neg = atomic < 0n;
  const a = neg ? -atomic : atomic;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0");
  const trimmed = frac.replace(/0+$/, "");
  const s = trimmed === "" ? `${whole}` : `${whole}.${trimmed}`;
  return neg && a !== 0n ? `-${s}` : s;
}

export const sumUsdc = (amounts: string[]): string =>
  atomicToUsdc(amounts.reduce((acc, a) => acc + usdcToAtomic(a), 0n));

export const subUsdc = (a: string, b: string): string =>
  atomicToUsdc(usdcToAtomic(a) - usdcToAtomic(b));

// ─── TaskEstimate (D-260-15) ──────────────────────────────────────

/** Money estimate per task — insert-only, versioned. A change is a
 *  new version row carrying a REQUIRED reason (G26); version 1 may
 *  carry one too but doesn't have to. `roleBudgets` seeds the fund
 *  defaults; `includedReworkIterations` bounds coder rework (G25). */
export const taskEstimateInputSchema = z.object({
  currency: z.string().min(1).max(8).default("USDC"),
  total: usdcDecimalSchema,
  roleBudgets: z.object({
    coder: usdcDecimalSchema,
    reviewer: usdcDecimalSchema,
  }),
  includedReworkIterations: z.number().int().min(0).max(20),
  /** Required when the task already has an estimate version. */
  reason: z.string().min(1).max(500).optional(),
  payload: z.unknown().optional(),
});
export type TaskEstimateInput = z.infer<typeof taskEstimateInputSchema>;

// ─── SliceEstimate (D-260-17 / r6) ────────────────────────────────

/** RESOURCE estimate for one execution ("slice" of work). The four
 *  characteristics stay separate fields — complexity / role
 *  requirement / token estimate / reward never merge into a blob. */
export const sliceEstimateInputSchema = z.object({
  complexityEstimate: z.string().min(1).max(64).optional(),
  roleRequirement: z.string().min(1).max(200),
  estimatedInputTokens: z.number().int().min(0),
  estimatedOutputTokens: z.number().int().min(0),
  reward: z.object({
    amount: usdcDecimalSchema,
    currency: z.string().min(1).max(8).default("USDC"),
  }),
  /** Estimator/model version tag (r6). */
  estimationVersion: z.string().min(1).max(64),
  /** Required when the execution already has an estimate version —
   *  this doubles as the operator extra-budget approval (G40). */
  reason: z.string().min(1).max(500).optional(),
  payload: z.unknown().optional(),
});
export type SliceEstimateInput = z.infer<typeof sliceEstimateInputSchema>;

// ─── ExecutionUsage (D-260-17, G35–G36) ───────────────────────────

/** Who reported the numbers — a claim and a verified fact are
 *  different rows, never a flag flip. */
export const USAGE_SOURCES = [
  "agent_reported",
  "provider_reported",
  "verified",
] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const usageInputSchema = z.object({
  /** Caller-supplied idempotency key — (executionId, operationId)
   *  is unique: a re-reported operation records once. */
  operationId: z.string().min(1).max(128),
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  cachedInputTokens: z.number().int().min(0).optional(),
  reasoningTokens: z.number().int().min(0).optional(),
  source: z.enum(USAGE_SOURCES),
  provider: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  recordedAtMs: z.number().int().positive().optional(),
  payload: z.unknown().optional(),
});
export type UsageInput = z.infer<typeof usageInputSchema>;

// ─── Budget signals (D-260-17, G38–G40) ───────────────────────────

export const BUDGET_SIGNALS = [
  "NONE",
  "BUDGET_WARNING",
  "BUDGET_EXHAUSTED",
] as const;
export type BudgetSignal = (typeof BUDGET_SIGNALS)[number];

export const BUDGET_WARNING_PCT = 80;
export const BUDGET_EXHAUSTED_PCT = 100;

/** The budget basis: Σ(inputTokens+outputTokens) across usage rows.
 *  cached/reasoning stay OUT of the basis — providers count them as
 *  subsets of the primary categories; adding them would double-count
 *  (G35/G36 categories never collapse — the totals report all four
 *  columns separately). */
export function deriveBudgetSignal(
  usedTokens: number,
  budgetTokens: number,
): BudgetSignal {
  if (budgetTokens <= 0) return usedTokens > 0 ? "BUDGET_EXHAUSTED" : "NONE";
  const pct = (usedTokens * 100) / budgetTokens;
  if (pct >= BUDGET_EXHAUSTED_PCT) return "BUDGET_EXHAUSTED";
  if (pct >= BUDGET_WARNING_PCT) return "BUDGET_WARNING";
  return "NONE";
}

/** Basis points for the event row — integer math, no float. */
export function pctBasisPoints(used: number, budget: number): number {
  if (budget <= 0) return used > 0 ? Number.MAX_SAFE_INTEGER : 0;
  return Math.floor((used * 10000) / budget);
}

// ─── Overrun classification (D-260-16) ────────────────────────────

/** Reference vocabulary — WHY usage exceeded the estimate. */
export const OVERRUN_REASONS = [
  "estimation_error",
  "context_overhead",
  "inefficient_execution",
  "model_limitation",
  "scope_change",
  "rework",
] as const;
export type OverrunReason = (typeof OVERRUN_REASONS)[number];

export const overrunInputSchema = z.object({
  reason: z.enum(OVERRUN_REASONS),
  notes: z.string().max(2000).optional(),
  payload: z.unknown().optional(),
});
export type OverrunInput = z.infer<typeof overrunInputSchema>;
