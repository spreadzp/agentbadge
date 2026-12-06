/**
 * SLICE-244-3 §9: pipeline orchestration. Stages per spec:
 *   captureManifest → buildCandidateSet → resolveArtifacts → normalizeMeasurements
 *   → applyRevocationOverlay → dedupe/canonicalReceipt → buildUnresolved
 *   → assembleGateInput → validateAgainstCoreSchema
 * Every stage is deterministic; nondeterministic inputs (wall clock, DB
 * metadata) never enter committed output. Errors classify per §11:
 * provider failure / causal inconsistency / in-bound node skew → retryable
 * abort; corruption/schema failure → terminal. Neither becomes a gate
 * decision and neither writes shipment events.
 */
import { GateInputSchema, type GateInput } from "@agentbadge/quality-gate";

import { jcsCanonical, keccak256Hex } from "../measurement/canonical";
import {
  buildUnresolvedEvidence,
  canonicalReceiptSelection,
  resolveRowArtifact,
  subjectAssetRefMatchesBindingScope,
  UNITS_TABLE_V1,
} from "./artifact-resolution";
import { captureRegistryFingerprint, type RegistryFingerprint } from "./cas-fingerprint";
import { buildCandidatePartition } from "./membership";
import { buildPartitionAudit } from "./partition-audit";
import { revocationDowngrades } from "./overlay";
import { captureManifest, classifyTemporalInconsistency, type SnapshotManifest } from "./snapshot-manifest";
import { EvidenceProviderError, type MeasurementEvidenceProvider } from "./provider";

const VERIFICATION_KINDS = ["integrity", "signature", "schema", "methodology", "source_trust"] as const;

export interface AssembleArgs {
  provider: MeasurementEvidenceProvider;
  shipmentId: string;
  hopIndex: number;
  eventLogHeadSeq: number;
  ingestWatermarkSeq: bigint;
  registryVersion: bigint;
  policyDigest: string;
  assemblerVersion: string;
  configVersion: string;
  evaluationAt: string;
  window: { fromMs: number; toMs: number };
  shipmentScope: { kind: "shipment" | "asset"; ref: string };
  subject: { subjectType: string; subjectId: string };
  policy: {
    policyVersion: string;
    rulesVersion: string;
    constraints: readonly {
      constraintId: string;
      dimension: string;
      property: string;
      unit: string;
      min?: string;
      max?: string;
      requiredVerifications: readonly string[];
      onViolation: string;
    }[];
    requiredDimensions: readonly string[];
  };
  nodeSkewBoundMs: number;
}

export type AssemblyOutcome =
  | {
      kind: "assembled";
      manifest: SnapshotManifest;
      gateInput: GateInput;
      gateInputDigest: string;
      candidateDigest: string;
      coreSchemaValid: boolean;
      partitionCounts: Record<string, number>;
      quarantinedReasonCounts: Record<string, number>;
      registryFingerprint: RegistryFingerprint;
    }
  | { kind: "retryable_abort"; reason: string }
  | { kind: "terminal_error"; reason: string };

export async function assembleEvidence(args: AssembleArgs): Promise<AssemblyOutcome> {
  const manifest = captureManifest({
    shipmentId: args.shipmentId,
    hopIndex: args.hopIndex,
    eventLogHeadSeq: args.eventLogHeadSeq,
    ingestWatermarkSeq: args.ingestWatermarkSeq,
    registryVersion: args.registryVersion,
    policyDigest: args.policyDigest,
    evaluationAt: args.evaluationAt,
    assemblerVersion: args.assemblerVersion,
    configVersion: args.configVersion,
  });

  let rows, registry, events;
  try {
    [rows, registry, events] = await Promise.all([
      args.provider.readIngestRows({ watermarkSeq: args.ingestWatermarkSeq }),
      args.provider.readRegistryAsOf(args.registryVersion),
      args.provider.readShipmentEvents({ shipmentId: args.shipmentId, headSeq: args.eventLogHeadSeq }),
    ]);
  } catch (err) {
    // §11: anything escaping the provider stage is a provider failure —
    // retryable abort, never a gate decision. The seam exists so that no
    // other error type can originate here; a raw throw simply means the
    // provider implementation failed to wrap it, which changes nothing
    // about the classification.
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "retryable_abort", reason: `provider failure: ${message}` };
  }

  // A12: visible timestamps must not exceed evaluationAt. receivedAt is the
  // server clock — a row past the cut means capture/clock inconsistency.
  const evalMs = Date.parse(args.evaluationAt);
  let worstSkew = 0;
  for (const row of rows) {
    worstSkew = Math.max(worstSkew, Date.parse(row.receivedAt) - evalMs);
  }
  for (const ev of events) {
    worstSkew = Math.max(worstSkew, Date.parse(ev.serverAppendAt) - evalMs);
  }
  const inconsistency = classifyTemporalInconsistency({ skewMs: worstSkew, nodeSkewBoundMs: args.nodeSkewBoundMs });
  if (inconsistency.kind === "terminal_ops_error") {
    return { kind: "terminal_error", reason: `visible timestamp exceeds evaluationAt by ${worstSkew}ms — beyond node-skew bound` };
  }
  if (inconsistency.kind === "retryable_abort") {
    return { kind: "retryable_abort", reason: `visible timestamp exceeds evaluationAt by ${worstSkew}ms — retry with fresh evaluationAt` };
  }

  const requiredProperties = new Set(args.policy.constraints.map((c) => c.property));
  const partition = buildCandidatePartition({
    rows,
    registry,
    requiredProperties,
    window: args.window,
    shipmentScope: args.shipmentScope,
    watermarkSeq: args.ingestWatermarkSeq,
  });

  // §12/A14: exact registry fingerprint for the bound-device set of this hop.
  let registryFingerprint;
  try {
    registryFingerprint = await captureRegistryFingerprint({
      provider: args.provider,
      bindings: registry.bindings,
      shipmentScope: args.shipmentScope,
      registryVersion: args.registryVersion,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "retryable_abort", reason: `registry fingerprint read failure: ${message}` };
  }

  // Artifact resolution + revocation overlay per included row. Artifact IO
  // happens after manifest fixation, outside any lock (§1).
  const unitFor = (property: string | null): string | null => {
    if (property === null) return null;
    const constraint = args.policy.constraints.find((c) => c.property === property);
    return constraint?.unit ?? UNITS_TABLE_V1[property] ?? null;
  };
  const resolved: { row: typeof partition.included[number]["row"]; measurement: import("./artifact-resolution").ResolvedMeasurement; trustFailed: boolean }[] = [];
  const unresolvedInputs: import("./artifact-resolution").UnresolvedInput[] = [];
  const bindingAssetMismatches = new Set<string>();
  for (const part of partition.included) {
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
    const resolution = resolveRowArtifact({ row, artifact, requiredUnit: unitFor(row.rowProperty) });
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
    // A11 consistency check: once membership is established from registry/ingest
    // facts, a verified artifact whose subjectAssetRef conflicts with the
    // binding's asset scope is integrity-suspect. The row is reclassified out
    // of the authoritative set as quarantined — it contributes no measurement,
    // no unresolved item, and no fingerprint power.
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
      revocations: registry.revocations,
      canonicalDeviceRef: row.canonicalDeviceRef,
      receivedAt: row.receivedAt,
    });
    resolved.push({ row, measurement: resolution.measurement, trustFailed });
  }

  // Canonical receipt (A7): per digest lowest-seq fully eligible wins.
  const winners = canonicalReceiptSelection(
    resolved.map((r) => ({ ...r, artifactDigest: r.measurement.artifactDigest, ingestSeq: r.row.ingestSeq, eligible: !r.trustFailed })),
  );
  const winnerRowIds = new Set(winners.map((w) => w.row.ingestId));
  // Shadowed-but-eligible duplicates keep their attestations out of the
  // canonical measurement stream; trust-failed rows stay as measurements
  // with source_trust=failed per the matrix (they are NOT unresolved).
  const measurements: unknown[] = [];
  const verificationFacts: unknown[] = [];
  const dimensionFor = (property: string): string => {
    const hit = [...args.policy.constraints]
      .filter((c) => c.property === property)
      .sort((a, b) => (a.constraintId < b.constraintId ? -1 : 1))[0];
    return hit?.dimension ?? property;
  };
  for (const entry of resolved) {
    const { measurement, row, trustFailed } = entry;
    if (!trustFailed && !winnerRowIds.has(row.ingestId)) continue;
    measurements.push({
      measurementId: measurement.measurementId,
      subjectId: args.subject.subjectId,
      dimension: dimensionFor(measurement.property),
      property: measurement.property,
      value: measurement.value,
      unit: measurement.unit,
      method: "unreported",
      measuredAt: measurement.observedAt,
      source: { sourceId: keccak256Hex(row.canonicalDeviceRef ?? ""), sourceClass: "device" },
      artifact: { artifactRef: measurement.artifactDigest, contentDigest: measurement.artifactDigest },
    });
    for (const kind of VERIFICATION_KINDS) {
      verificationFacts.push({
        factId: `vf:${measurement.measurementId}:${kind}`,
        measurementId: measurement.measurementId,
        kind,
        outcome: kind === "source_trust" && trustFailed ? "failed" : "verified",
      });
    }
  }

  const disputeFacts = events
    .filter((e) => e.verdictSlot?.verdict === "fail" && e.verdictSlot.hopIndex === args.hopIndex)
    .map((e) => ({
      disputeId: `disp:${e.eventId}`,
      subjectId: args.subject.subjectId,
      status: "active" as const,
      disputeType: "canonical_verdict_fail",
      actor: "canonical-verdict",
    }));

  const gateInput = {
    gateInputSchemaVersion: "1" as const,
    subject: { subjectType: args.subject.subjectType, subjectId: args.subject.subjectId },
    policy: {
      policyVersion: args.policy.policyVersion,
      rulesVersion: args.policy.rulesVersion,
      constraints: args.policy.constraints,
      requiredDimensions: args.policy.requiredDimensions,
    },
    evaluationAt: args.evaluationAt,
    measurements,
    verificationFacts,
    disputeFacts,
    unresolvedEvidence: buildUnresolvedEvidence(unresolvedInputs),
  };

  // §9: output MUST validate against the core schema — a failure here is a
  // terminal assembly bug, never a gate decision.
  const parsed = GateInputSchema.safeParse(gateInput);
  if (!parsed.success) {
    return { kind: "terminal_error", reason: `core schema validation failed: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 400)}` };
  }

  const gateInputDigest = keccak256Hex(jcsCanonical(parsed.data));
  const { partitionCounts, quarantinedReasonCounts, candidateDigest } = buildPartitionAudit({
    partition,
    bindingAssetMismatches,
    includedMeasurementCount: resolved.length,
    unresolvedCount: unresolvedInputs.length,
  });

  return {
    kind: "assembled",
    manifest,
    gateInput: parsed.data,
    gateInputDigest,
    candidateDigest,
    coreSchemaValid: true,
    partitionCounts,
    quarantinedReasonCounts,
    registryFingerprint,
  };
}
