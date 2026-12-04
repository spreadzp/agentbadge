/**
 * EPIC-283 SLICE-283-6: usage metering for scan-report.
 *
 * Price derives from measurable volume (rules evaluated), fixed at quote
 * time into payment requirements. UsageRecord separates three facts (C4):
 * what was paid, whether the operation completed, what was actually consumed.
 * No auto-adjustment after settlement (Q6): estimate/actual divergence is
 * visible as a discrepancy, never a second charge.
 */

export interface ScanMeteringTariff {
  baseFeeAtomic: bigint;
  perRuleFeeAtomic: bigint;
  maxUnits: number;
  fullScanRuleEstimate: number;
  perBundleRuleEstimate: number;
}

/** Testnet-scale tariff: full-scan estimate lands near the legacy flat 0.01 HBAR. */
export const SCAN_REPORT_TARIFF: ScanMeteringTariff = {
  baseFeeAtomic: 100_000n, // 0.001 HBAR
  perRuleFeeAtomic: 5_000n, // 0.00005 HBAR per rule
  maxUnits: 220,
  fullScanRuleEstimate: 160,
  perBundleRuleEstimate: 40,
};

export interface ScanVolumeInput {
  bundles?: string[];
}

export function estimateScanUnits(input: ScanVolumeInput, tariff: ScanMeteringTariff = SCAN_REPORT_TARIFF): number {
  const bundles = input.bundles?.filter((b) => typeof b === "string" && b.length > 0) ?? [];
  const raw = bundles.length === 0
    ? tariff.fullScanRuleEstimate
    : bundles.length * tariff.perBundleRuleEstimate;
  return Math.min(Math.max(raw, 1), tariff.maxUnits);
}

export function priceForUnits(units: number, tariff: ScanMeteringTariff = SCAN_REPORT_TARIFF): string {
  const capped = Math.min(Math.max(Math.floor(units), 1), tariff.maxUnits);
  return (tariff.baseFeeAtomic + tariff.perRuleFeeAtomic * BigInt(capped)).toString();
}

/** Recover the capped estimate from a tariff-generated price. Used by the recorder,
 * whose authoritative input is the amount that was actually put into payment requirements. */
export function unitsForPrice(priceAtomic: string, tariff: ScanMeteringTariff = SCAN_REPORT_TARIFF): number {
  const price = BigInt(priceAtomic);
  if (price <= tariff.baseFeeAtomic) return 1;
  const units = Number((price - tariff.baseFeeAtomic) / tariff.perRuleFeeAtomic);
  return Math.min(Math.max(units, 1), tariff.maxUnits);
}

export function quoteForScan(input: ScanVolumeInput, tariff: ScanMeteringTariff = SCAN_REPORT_TARIFF) {
  const estimatedUnits = estimateScanUnits(input, tariff);
  return {
    skuId: "hedera:scan-report" as const,
    estimatedUnits,
    priceAtomic: priceForUnits(estimatedUnits, tariff),
    unit: "rulesEvaluated" as const,
    tariff: {
      baseFeeAtomic: tariff.baseFeeAtomic.toString(),
      perRuleFeeAtomic: tariff.perRuleFeeAtomic.toString(),
      maxUnits: tariff.maxUnits,
    },
    validForSeconds: 300,
  };
}

export type UsageDiscrepancyKind = "over_estimate" | "under_estimate" | "op_failed" | "op_incomplete";

export interface UsageRecord {
  evidenceRef: string; // settle tx id — join key to hederaPaymentEvidence
  skuId: string;
  payer: string | null;
  paidAmountAtomic: string;
  estimatedUnits: number;
  actualUnits: number | null;
  opCompleted: boolean;
  discrepancy: { kind: UsageDiscrepancyKind; delta: number | null } | null;
  recordedAtMs: string;
}

/** Pure discrepancy logic — exported for tests (C4/Q6 semantics). */
export function buildUsageRecord(args: {
  evidenceRef: string;
  skuId: string;
  payer: string | null;
  paidAmountAtomic: string;
  estimatedUnits: number;
  actualUnits: number | null;
  opCompleted: boolean;
  nowMs?: number;
}): UsageRecord {
  let discrepancy: UsageRecord["discrepancy"] = null;
  if (!args.opCompleted) {
    discrepancy = { kind: "op_failed", delta: null };
  } else if (args.actualUnits != null && args.actualUnits < args.estimatedUnits) {
    discrepancy = { kind: "over_estimate", delta: args.estimatedUnits - args.actualUnits };
  } else if (args.actualUnits != null && args.actualUnits > args.estimatedUnits) {
    discrepancy = { kind: "under_estimate", delta: args.actualUnits - args.estimatedUnits };
  }
  return {
    evidenceRef: args.evidenceRef,
    skuId: args.skuId,
    payer: args.payer,
    paidAmountAtomic: args.paidAmountAtomic,
    estimatedUnits: args.estimatedUnits,
    actualUnits: args.actualUnits,
    opCompleted: args.opCompleted,
    discrepancy,
    recordedAtMs: String(args.nowMs ?? Date.now()),
  };
}

export interface UsageStore {
  kind: "postgres" | "memory";
  insert(record: UsageRecord): Promise<void>;
  get(evidenceRef: string): Promise<UsageRecord | null>;
}
