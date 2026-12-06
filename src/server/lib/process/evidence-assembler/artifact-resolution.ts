/**
 * SLICE-244-3 §7/§8 (R3-14, A7, A9): artifact resolution, the closed
 * cause→representation matrix, canonical receipt selection, unresolved
 * evidence construction.
 *
 * The matrix is closed (A9 verbatim): identity/integrity/schema/methodology
 * failures become unresolvedEvidence; trust-plane failures stay on the
 * measurement path with source_trust=failed. One row never lands in both.
 */
import { jcsCanonical } from "../measurement/canonical";
import type { ArtifactBytesResult } from "./provider";

/** Closed v1 property→units table (§7): `other` intentionally absent —
 *  it has no default unit and never satisfies requirements. */
export const UNITS_TABLE_V1: Readonly<Record<string, string>> = {
  temperature: "Cel",
  weight: "kg",
  humidity: "%",
  pressure: "Pa",
  dimension: "m",
};

export const OBSERVATION_SCHEMA_V1 = "measurement-observation/1";

export type UnresolvedCause =
  | "artifact_digest_mismatch"
  | "artifact_missing"
  | "artifact_invalid"
  | "unsupported_schema"
  | "methodology_mismatch"
  | "resolution_incomplete";

export interface ResolutionRow {
  ingestId: string;
  ingestSeq: bigint;
  artifactDigest: string | null;
  rowProperty: string | null;
  assessedTrustLevel: string | null;
  receivedAt: string;
}

export interface ResolvedMeasurement {
  measurementId: string;
  ingestRowId: string;
  ingestSeq: bigint;
  property: string;
  value: string;
  unit: string;
  observedAt: string;
  artifactDigest: string;
  artifactBytes: string;
  assessedTrustLevel: string | null;
}

export type ArtifactResolution =
  | { kind: "measurement"; measurement: ResolvedMeasurement }
  | { kind: "unresolved"; reason: UnresolvedCause };

const unresolved = (reason: UnresolvedCause): ArtifactResolution => ({ kind: "unresolved", reason });

/** Resolve one authoritative row's artifact through the closed matrix.
 *  Order matters only for determinism of the single output reason:
 *  integrity causes precede schema, schema precedes methodology. */
export function resolveRowArtifact(args: {
  row: ResolutionRow;
  artifact: ArtifactBytesResult;
  requiredUnit: string | null;
}): ArtifactResolution {
  const { row, artifact } = args;
  if (artifact.kind === "missing") return unresolved("artifact_missing");
  if (row.artifactDigest === null || artifact.contentDigest !== row.artifactDigest) {
    return unresolved("artifact_digest_mismatch");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(artifact.bytes);
  } catch {
    return unresolved("artifact_invalid");
  }
  if (typeof parsed !== "object" || parsed === null) return unresolved("artifact_invalid");
  const obs = parsed as Record<string, unknown>;
  if (obs["schema"] !== OBSERVATION_SCHEMA_V1) return unresolved("unsupported_schema");
  if (
    typeof obs["property"] !== "string" ||
    typeof obs["value"] !== "string" ||
    typeof obs["unit"] !== "string" ||
    typeof obs["observedAt"] !== "string"
  ) {
    return unresolved("artifact_invalid");
  }
  if (row.rowProperty !== null && obs["property"] !== row.rowProperty) {
    return unresolved("methodology_mismatch");
  }
  const tableUnit = UNITS_TABLE_V1[obs["property"] as string];
  const requiredUnit = args.requiredUnit ?? tableUnit ?? null;
  if (requiredUnit !== null && obs["unit"] !== requiredUnit) {
    return unresolved("methodology_mismatch");
  }
  return {
    kind: "measurement",
    measurement: {
      measurementId: `meas:${row.ingestId}`,
      ingestRowId: row.ingestId,
      ingestSeq: row.ingestSeq,
      property: obs["property"] as string,
      value: obs["value"] as string,
      unit: obs["unit"] as string,
      observedAt: obs["observedAt"] as string,
      artifactDigest: row.artifactDigest,
      artifactBytes: artifact.bytes,
      assessedTrustLevel: row.assessedTrustLevel,
    },
  };
}


/** A11 consistency check helper: the artifact's subjectAssetRef is compared
 *  against the registry binding's asset scope in canonical form. This never
 *  derives membership from artifact self-description — callers use it only
 *  to quarantine an already-membership-eligible row when two verified facts
 *  conflict. Invalid/missing subject data cannot match a scope. */
export function subjectAssetRefMatchesBindingScope(args: {
  artifactBytes: string;
  scopeRef: string;
}): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args.artifactBytes);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const subject = (parsed as Record<string, unknown>)["subjectAssetRef"];
  if (typeof subject !== "object" || subject === null) return false;
  return jcsCanonical(subject) === args.scopeRef;
}

/**
 * Canonical receipt (A7): per artifactDigest the lowest-ingestSeq row
 * satisfying the FULL eligibility predicate wins. Failing rows never shadow
 * an eligible successor; a digest with no eligible row yields no receipt.
 * Byte-equivalence conflicts are impossible by content addressing here —
 * the digest IS the content identity.
 */
export function canonicalReceiptSelection<T extends { artifactDigest: string | null; ingestSeq: bigint; eligible: boolean }>(
  rows: readonly T[],
): T[] {
  const winners = new Map<string, T>();
  for (const row of rows) {
    if (!row.eligible || row.artifactDigest === null) continue;
    const existing = winners.get(row.artifactDigest);
    if (!existing || row.ingestSeq < existing.ingestSeq) {
      winners.set(row.artifactDigest, row);
    }
  }
  return [...winners.values()].sort((a, b) => (a.ingestSeq < b.ingestSeq ? -1 : 1));
}

export const UNRESOLVED_CAUSES: readonly UnresolvedCause[] = [
  "artifact_missing",
  "artifact_invalid",
  "artifact_digest_mismatch",
  "unsupported_schema",
  "methodology_mismatch",
  "resolution_incomplete",
];

export interface UnresolvedInput {
  ingestId: string;
  ingestSeq: bigint;
  reason: UnresolvedCause;
  artifactDigest: string | null;
  canonicalDeviceRef: string | null;
  rowProperty: string | null;
  subjectAssetRef?: string | null;
}

export interface UnresolvedEvidenceOut {
  unresolvedId: string;
  ingestRowId: string;
  ingestSeq: string;
  artifactRef?: string;
  contentDigest?: string;
  canonicalDeviceRef?: string;
  rowProperty?: string;
  reason: UnresolvedCause;
}

/** Deterministic construction: unresolvedId = unres:<ingestRowId>:<reason>,
 *  dedup by (row, reason), sorted by unresolvedId (R3-20). */
export function buildUnresolvedEvidence(inputs: readonly UnresolvedInput[]): UnresolvedEvidenceOut[] {
  const seen = new Map<string, UnresolvedEvidenceOut>();
  for (const input of inputs) {
    if (!UNRESOLVED_CAUSES.includes(input.reason)) {
      throw new Error(`buildUnresolvedEvidence: reason outside the closed enum: ${String(input.reason)}`);
    }
    const unresolvedId = `unres:${input.ingestId}:${input.reason}`;
    if (seen.has(unresolvedId)) continue;
    seen.set(unresolvedId, {
      unresolvedId,
      ingestRowId: input.ingestId,
      ingestSeq: input.ingestSeq.toString(),
      ...(input.artifactDigest ? { artifactRef: input.artifactDigest, contentDigest: input.artifactDigest } : {}),
      ...(input.canonicalDeviceRef ? { canonicalDeviceRef: input.canonicalDeviceRef } : {}),
      ...(input.rowProperty ? { rowProperty: input.rowProperty } : {}),
      reason: input.reason,
    });
  }
  return [...seen.values()].sort((a, b) => (a.unresolvedId < b.unresolvedId ? -1 : 1));
}
