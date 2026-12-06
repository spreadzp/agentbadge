/**
 * SLICE-244-3 provider seam: every DB/artifact access sits behind this
 * interface. The supply-chain domain never imports Prisma directly;
 * provider unavailability is a typed failure, never a silent null.
 * Artifact IO happens after manifest fixation, outside any lock.
 */

export class EvidenceProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceProviderError";
  }
}

export interface IngestRowSnapshot {
  ingestId: string;
  ingestSeq: bigint;
  status: string;
  canonicalDeviceRef: string | null;
  rowProperty: string | null;
  artifactDigest: string | null;
  observedAt: string | null;
  receivedAt: string;
  signatureVerdict: string;
  bindingVerdict: string;
  temporalVerdict: string;
  assessedTrustLevel: string | null;
}

export interface RegistrySnapshotBinding {
  bindingId: string;
  canonicalDeviceRef: string;
  scopeKind: "shipment" | "asset";
  scopeRef: string;
  validFrom: string;
  validTo: string | null;
  registryVersion: bigint;
}

export interface RegistrySnapshotRevocation {
  revocationId: string;
  canonicalDeviceRef: string;
  /** Compromise/decommission window start — matched against server
   *  receivedAt ONLY, never observedAt (A4). */
  effectiveFrom: string;
  effectiveTo: string | null;
  kind: "compromise" | "decommission";
  registryVersion: bigint;
}

export interface RegistrySnapshot {
  bindings: RegistrySnapshotBinding[];
  revocations: RegistrySnapshotRevocation[];
}

/** A14 exact fingerprint input: id+version of registry records visible at
 *  the captured registry version for one bound-device set. */
export interface RegistryRecordVersionSnapshot {
  recordKind: "binding";
  recordId: string;
  registryVersion: bigint;
}

export interface CanonicalEventSnapshot {
  eventId: string;
  eventSeq: number;
  eventType: string;
  /** Hop index for hop-scoped canonical events (handoff/pay/verify), when
   *  applicable. The domain reader normalizes payload hopIndex into this seam. */
  hopIndex?: number;
  serverAppendAt: string;
  /** Canonical per-hop verdict slot when present (A16): verify outcome or
   *  pre-payment disputeHop fail writes the SAME slot. */
  verdictSlot?: { hopIndex: number; verdict: string } | null;
  /** Manual-ops resolution record seam (A17). outcome is raw at the seam and
   *  validated against the closed enum by the assembler; writer implementation
   *  belongs to 244-7. */
  resolutionSlot?: {
    resolutionId: string;
    disputeId: string;
    hopIndex: number;
    outcome: string;
  } | null;
}

export type ArtifactBytesResult =
  | { kind: "found"; bytes: string; contentDigest: string }
  | { kind: "missing" };

export interface MeasurementEvidenceProvider {
  readIngestRows(args: { watermarkSeq: bigint }): Promise<IngestRowSnapshot[]>;
  readArtifact(digest: string): Promise<ArtifactBytesResult>;
  readRegistryAsOf(version: bigint): Promise<RegistrySnapshot>;
  readRegistryRecordVersions(args: { deviceRefs: readonly string[]; asOfVersion: bigint }): Promise<RegistryRecordVersionSnapshot[]>;
  readShipmentEvents(args: { shipmentId: string; headSeq: number }): Promise<CanonicalEventSnapshot[]>;
}

/** Test/in-memory implementation. `failNext` simulates transient provider
 *  failure — the error must surface typed so the assembler can classify it
 *  as a retryable abort rather than deciding anything. */
export class InMemoryEvidenceProvider implements MeasurementEvidenceProvider {
  private readonly rows: IngestRowSnapshot[] = [];
  private readonly artifacts = new Map<string, { bytes: string; contentDigest: string }>();
  private registry: RegistrySnapshot = { bindings: [], revocations: [] };
  private events: CanonicalEventSnapshot[] = [];
  private failure: string | null = null;

  addRow(row: IngestRowSnapshot): void {
    this.rows.push(row);
  }
  addArtifact(digest: string, bytes: string, contentDigest: string): void {
    this.artifacts.set(digest, { bytes, contentDigest });
  }
  setRegistry(snapshot: RegistrySnapshot): void {
    this.registry = snapshot;
  }
  setEvents(events: CanonicalEventSnapshot[]): void {
    this.events = events;
  }
  failNext(message: string): void {
    this.failure = message;
  }

  private checkFailure(): void {
    if (this.failure) {
      const message = this.failure;
      this.failure = null;
      throw new EvidenceProviderError(message);
    }
  }

  async readIngestRows(args: { watermarkSeq: bigint }): Promise<IngestRowSnapshot[]> {
    this.checkFailure();
    return Promise.resolve(
      this.rows
        .filter((r) => r.ingestSeq <= args.watermarkSeq)
        .sort((a, b) => (a.ingestSeq < b.ingestSeq ? -1 : 1))
        .map((r) => ({ ...r })),
    );
  }

  async readArtifact(digest: string): Promise<ArtifactBytesResult> {
    this.checkFailure();
    const hit = this.artifacts.get(digest);
    return Promise.resolve(hit ? { kind: "found", ...hit } : { kind: "missing" });
  }

  async readRegistryAsOf(version: bigint): Promise<RegistrySnapshot> {
    this.checkFailure();
    return Promise.resolve({
      bindings: this.registry.bindings.filter((b) => b.registryVersion <= version).map((b) => ({ ...b })),
      revocations: this.registry.revocations.filter((r) => r.registryVersion <= version).map((r) => ({ ...r })),
    });
  }

  async readRegistryRecordVersions(args: { deviceRefs: readonly string[]; asOfVersion: bigint }): Promise<RegistryRecordVersionSnapshot[]> {
    this.checkFailure();
    const wanted = new Set(args.deviceRefs);
    return Promise.resolve(
      this.registry.bindings
        .filter((b) => wanted.has(b.canonicalDeviceRef) && b.registryVersion <= args.asOfVersion)
        .map((b) => ({ recordKind: "binding" as const, recordId: b.bindingId, registryVersion: b.registryVersion })),
    );
  }

  async readShipmentEvents(args: { shipmentId: string; headSeq: number }): Promise<CanonicalEventSnapshot[]> {
    this.checkFailure();
    void args;
    return Promise.resolve(
      this.events.filter((e) => e.eventSeq <= args.headSeq).map((e) => ({ ...e })),
    );
  }
}
