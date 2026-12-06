/** SLICE-244-3 §9/A1: candidate partition audit construction. Quarantined
 *  rows are represented as per-reason counts only — never enumeration — and
 *  the authoritative fingerprint excludes rows reclassified into quarantine
 *  by post-resolution consistency checks (A11). */
import { jcsCanonical, keccak256Hex } from "../measurement/canonical";
import type { CandidatePartition } from "./membership";

const canonicalDigestObject = (value: unknown): unknown => {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(canonicalDigestObject);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, canonicalDigestObject(v)]),
    );
  }
  return value;
};

export interface PartitionAudit {
  partitionCounts: Record<string, number>;
  quarantinedReasonCounts: Record<string, number>;
  candidateDigest: string;
}

export function buildPartitionAudit(args: {
  partition: CandidatePartition;
  bindingAssetMismatches: ReadonlySet<string>;
  includedMeasurementCount: number;
  unresolvedCount: number;
}): PartitionAudit {
  const { partition, bindingAssetMismatches } = args;
  const quarantinedReasonCounts: Record<string, number> = {};
  for (const part of partition.quarantined) {
    const reason = part.reason ?? "unspecified";
    quarantinedReasonCounts[reason] = (quarantinedReasonCounts[reason] ?? 0) + 1;
  }
  if (bindingAssetMismatches.size > 0) {
    quarantinedReasonCounts.binding_asset_mismatch =
      (quarantinedReasonCounts.binding_asset_mismatch ?? 0) + bindingAssetMismatches.size;
  }

  const authoritativeRowIds = partition.included
    .map((p) => p.row.ingestId)
    .filter((ingestId) => !bindingAssetMismatches.has(ingestId))
    .sort();
  const partitionCounts: Record<string, number> = {
    included: args.includedMeasurementCount,
    quarantined: partition.quarantined.length + bindingAssetMismatches.size,
    property_not_required: partition.propertyNotRequired.length,
    outside_window: partition.outsideWindow.length,
    unresolved: args.unresolvedCount,
    terminal_error: 0,
  };
  const candidateDigest = keccak256Hex(jcsCanonical(canonicalDigestObject({
    authoritative: authoritativeRowIds,
    partitionCounts,
    quarantinedReasonCounts,
  })));
  return { partitionCounts, quarantinedReasonCounts, candidateDigest };
}
