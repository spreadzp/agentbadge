/** SLICE-244-3 artifact resolution stage: resolves every membership-included
 *  row through the closed A9 matrix, applies the A11 binding/asset consistency
 *  quarantine, and evaluates the revocation overlay. Artifact IO happens only
 *  after manifest fixation; provider failure is typed as retryable abort. */
import {
  resolveRowArtifact,
  subjectAssetRefMatchesBindingScope,
  type ResolvedMeasurement,
  type UnresolvedInput,
} from "./artifact-resolution";
import type { PartitionedRow } from "./membership";
import { revocationDowngrades } from "./overlay";
import {
  EvidenceProviderError,
  type MeasurementEvidenceProvider,
  type RegistrySnapshotRevocation,
} from "./provider";

export interface ResolvedEvidenceRow {
  row: PartitionedRow["row"];
  measurement: ResolvedMeasurement;
  trustFailed: boolean;
}

export type CandidateArtifactResolution =
  | {
      kind: "resolved";
      resolved: ResolvedEvidenceRow[];
      unresolvedInputs: UnresolvedInput[];
      bindingAssetMismatches: Set<string>;
    }
  | { kind: "retryable_abort"; reason: string };

export async function resolveCandidateArtifacts(args: {
  provider: MeasurementEvidenceProvider;
  included: readonly PartitionedRow[];
  revocations: readonly RegistrySnapshotRevocation[];
  unitFor: (property: string | null) => string | null;
}): Promise<CandidateArtifactResolution> {
  const resolved: ResolvedEvidenceRow[] = [];
  const unresolvedInputs: UnresolvedInput[] = [];
  const bindingAssetMismatches = new Set<string>();

  for (const part of args.included) {
    const row = part.row;
    let artifact;
    try {
      artifact = await args.provider.readArtifact(row.artifactDigest ?? "");
    } catch (err) {
      if (err instanceof EvidenceProviderError) {
        return { kind: "retryable_abort", reason: `artifact read failure: ${err.message}` };
      }
      throw err;
    }
    const resolution = resolveRowArtifact({ row, artifact, requiredUnit: args.unitFor(row.rowProperty) });
    if (resolution.kind === "unresolved") {
      unresolvedInputs.push({
        ingestId: row.ingestId,
        ingestSeq: row.ingestSeq,
        reason: resolution.reason,
        artifactDigest: row.artifactDigest,
        canonicalDeviceRef: row.canonicalDeviceRef,
        rowProperty: row.rowProperty,
      });
      continue;
    }
    // A11 consistency check: registry/ingest facts established membership;
    // a conflicting verified artifact is integrity-suspect quarantine with
    // zero measurement, unresolved, or fingerprint power.
    if (
      part.binding?.scopeKind === "asset" &&
      !subjectAssetRefMatchesBindingScope({
        artifactBytes: resolution.measurement.artifactBytes,
        scopeRef: part.binding.scopeRef,
      })
    ) {
      bindingAssetMismatches.add(row.ingestId);
      continue;
    }
    const trustFailed = row.canonicalDeviceRef !== null && revocationDowngrades({
      revocations: args.revocations,
      canonicalDeviceRef: row.canonicalDeviceRef,
      receivedAt: row.receivedAt,
    });
    resolved.push({ row, measurement: resolution.measurement, trustFailed });
  }

  return { kind: "resolved", resolved, unresolvedInputs, bindingAssetMismatches };
}
