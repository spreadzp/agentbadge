/**
 * SLICE-244-3 production provider: wires the assembler seam to the real
 * database stores. Shipment events come through an injected reader — the
 * supply-chain event log is domain-owned, so this module never reaches into
 * it directly. Provider failures surface as EvidenceProviderError, never a
 * silent null.
 */
import type {
  ArtifactStore,
  DeviceBindingStore,
  MeasurementIngestStore,
} from "@agentbadge/database";

import {
  EvidenceProviderError,
  type ArtifactBytesResult,
  type CanonicalEventSnapshot,
  type IngestRowSnapshot,
  type MeasurementEvidenceProvider,
  type RegistryRecordVersionSnapshot,
  type RegistrySnapshot,
} from "./provider.js";

export type ShipmentEventReader = (args: {
  shipmentId: string;
  headSeq: number;
}) => Promise<CanonicalEventSnapshot[]>;

export interface DatabaseEvidenceProviderDeps {
  measurementIngests: MeasurementIngestStore;
  artifacts: ArtifactStore;
  deviceBindings: DeviceBindingStore;
  readEvents: ShipmentEventReader;
}

export class DatabaseEvidenceProvider implements MeasurementEvidenceProvider {
  constructor(private readonly deps: DatabaseEvidenceProviderDeps) {}

  async readIngestRows(args: { watermarkSeq: bigint }): Promise<IngestRowSnapshot[]> {
    try {
      const rows = await this.deps.measurementIngests.listRowsUpToWatermark(args.watermarkSeq);
      return rows.map((row) => ({
        ingestId: row.ingestId,
        ingestSeq: row.ingestSeq,
        status: row.status,
        canonicalDeviceRef: row.canonicalDeviceRef,
        rowProperty: row.property,
        artifactDigest: row.artifactDigest,
        observedAt: row.observedAt,
        receivedAt: row.receivedAt,
        signatureVerdict: row.signatureVerdict,
        bindingVerdict: row.bindingVerdict,
        temporalVerdict: row.temporalVerdict,
        assessedTrustLevel: row.assessedTrustLevel,
      }));
    } catch (err) {
      throw new EvidenceProviderError(
        `ingest row scan failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async readArtifact(digest: string): Promise<ArtifactBytesResult> {
    try {
      const artifact = await this.deps.artifacts.getArtifact(digest);
      if (artifact === null) return { kind: "missing" };
      return {
        kind: "found",
        // Canonical JSON text exactly as stored — never reparsed, never re-encoded.
        bytes: artifact.canonicalJson,
        contentDigest: artifact.digest,
      };
    } catch (err) {
      throw new EvidenceProviderError(
        `artifact read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async readRegistryAsOf(version: bigint): Promise<RegistrySnapshot> {
    try {
      const records = await this.deps.deviceBindings.allBindingsAsOf(version);
      return {
        bindings: records.map((record) => ({
          bindingId: record.bindingId,
          canonicalDeviceRef: record.canonicalDeviceRef,
          scopeKind: record.scopeKind,
          scopeRef: record.scopeRef,
          validFrom: record.validFrom,
          validTo: record.validTo,
          registryVersion: record.registryVersion,
        })),
        // No revocation store exists as of 244-3 — the empty set here is the
        // honest pre-revocation-registry state, not a fabricated claim. When
        // revocations land (later slice), this scan extends without a seam
        // change. Membership/overlay semantics are unchanged either way.
        revocations: [],
      };
    } catch (err) {
      throw new EvidenceProviderError(
        `registry read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async readRegistryRecordVersions(args: { deviceRefs: readonly string[]; asOfVersion: bigint }): Promise<RegistryRecordVersionSnapshot[]> {
    try {
      const records = await this.deps.deviceBindings.registryRecordVersionsForDevices(args.deviceRefs, args.asOfVersion);
      return records.map((record) => ({
        recordKind: record.recordKind,
        recordId: record.recordId,
        registryVersion: record.registryVersion,
      }));
    } catch (err) {
      throw new EvidenceProviderError(
        `registry fingerprint read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async readShipmentEvents(args: { shipmentId: string; headSeq: number }): Promise<CanonicalEventSnapshot[]> {
    try {
      return await this.deps.readEvents(args);
    } catch (err) {
      throw new EvidenceProviderError(
        `shipment event read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  visibleWatermarkSeq(): Promise<bigint> {
    return this.deps.measurementIngests.visibleWatermarkSeq();
  }

  visibleRegistryVersion(): Promise<bigint> {
    return this.deps.deviceBindings.visibleRegistryVersion();
  }
}
