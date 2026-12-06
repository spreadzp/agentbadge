/**
 * SLICE-244-3 §2 (R3-12, A1, A8, A11): authoritative universe membership.
 *
 * Membership derives ONLY from server/ingest-row metadata and the registry
 * snapshot — never from artifact self-description. Quarantined rows have
 * zero gate power: no validity, no violation, no blocking; they enter the
 * partition audit as per-reason counts, not enumeration (A1). Every
 * candidate gets exactly one disposition.
 */
import type { IngestRowSnapshot, RegistrySnapshotBinding } from "./provider";

export type CandidateRow = IngestRowSnapshot;

export interface RegistrySnapshotInput {
  bindings: RegistrySnapshotBinding[];
  revocations: unknown[];
}

export type Disposition =
  | "included"
  | "quarantined"
  | "property_not_required"
  | "outside_window"
  | "unresolved"
  | "terminal_error";

export interface PartitionedRow {
  row: CandidateRow;
  disposition: Disposition;
  reason?: string;
  binding?: RegistrySnapshotBinding;
}

export interface CandidatePartition {
  included: PartitionedRow[];
  quarantined: PartitionedRow[];
  propertyNotRequired: PartitionedRow[];
  outsideWindow: PartitionedRow[];
  /** Rows beyond the watermark are not candidates at all — tracked for
   *  audit completeness, never evaluated. */
  invisible: CandidateRow[];
}

const bindingValidAt = (
  b: RegistrySnapshotBinding,
  atMs: number,
): boolean => {
  const from = Date.parse(b.validFrom);
  const to = b.validTo === null ? null : Date.parse(b.validTo);
  return atMs >= from && (to === null || atMs < to);
};

/** A11 write-validation guarantees one device binds one scope at a time,
 *  but as-of snapshots can still hold multiple sequential bindings. The
 *  membership question needs a binding active at BOTH instants — acceptance
 *  and effective measurement time. */
function bindingCovering(
  bindings: readonly RegistrySnapshotBinding[],
  deviceRef: string,
  scope: { kind: "shipment" | "asset"; ref: string },
  acceptanceMs: number,
  effectiveMs: number,
): RegistrySnapshotBinding | null {
  for (const b of bindings) {
    if (b.canonicalDeviceRef !== deviceRef) continue;
    if (b.scopeKind !== scope.kind || b.scopeRef !== scope.ref) continue;
    if (bindingValidAt(b, acceptanceMs) && bindingValidAt(b, effectiveMs)) return b;
  }
  return null;
}

export function buildCandidatePartition(args: {
  rows: readonly CandidateRow[];
  registry: RegistrySnapshotInput;
  requiredProperties: ReadonlySet<string>;
  window: { fromMs: number; toMs: number };
  shipmentScope: { kind: "shipment" | "asset"; ref: string };
  watermarkSeq?: bigint;
}): CandidatePartition {
  const out: CandidatePartition = {
    included: [],
    quarantined: [],
    propertyNotRequired: [],
    outsideWindow: [],
    invisible: [],
  };
  for (const row of args.rows) {
    if (args.watermarkSeq !== undefined && row.ingestSeq > args.watermarkSeq) {
      out.invisible.push(row);
      continue;
    }
    if (row.status !== "ACCEPTED") {
      out.quarantined.push({ row, disposition: "quarantined", reason: `status_${row.status.toLowerCase()}` });
      continue;
    }
    // Ingest-time verdicts are immutable facts (A10): the assembler never
    // re-verifies. Anything not VALID never gained legitimate ACCEPTED power
    // — treated as integrity-suspect quarantine, exactly as A11 prescribes
    // for conflicting registry/artifact evidence.
    if (row.signatureVerdict !== "VALID") {
      out.quarantined.push({ row, disposition: "quarantined", reason: "signature_verdict_not_valid" });
      continue;
    }
    if (row.bindingVerdict !== "VALID") {
      out.quarantined.push({ row, disposition: "quarantined", reason: "binding_verdict_not_valid" });
      continue;
    }
    if (row.temporalVerdict !== "VALID") {
      out.quarantined.push({ row, disposition: "quarantined", reason: "temporal_verdict_not_valid" });
      continue;
    }
    if (row.canonicalDeviceRef === null || row.observedAt === null) {
      out.quarantined.push({ row, disposition: "quarantined", reason: "accepted_row_missing_immutable_fields" });
      continue;
    }
    const binding = bindingCovering(
      args.registry.bindings,
      row.canonicalDeviceRef,
      args.shipmentScope,
      Date.parse(row.receivedAt),
      Date.parse(row.observedAt),
    );
    if (!binding) {
      out.quarantined.push({ row, disposition: "quarantined", reason: "no_binding_covering_acceptance_and_measurement" });
      continue;
    }
    if (row.rowProperty === null || !args.requiredProperties.has(row.rowProperty)) {
      out.propertyNotRequired.push({ row, disposition: "property_not_required", binding });
      continue;
    }
    const measuredMs = Date.parse(row.observedAt);
    if (!(measuredMs >= args.window.fromMs && measuredMs < args.window.toMs)) {
      out.outsideWindow.push({ row, disposition: "outside_window", binding });
      continue;
    }
    out.included.push({ row, disposition: "included", binding });
  }
  return out;
}
