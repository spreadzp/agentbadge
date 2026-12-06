/** SLICE-244-3 §12/A14: registry component of the execution-facing CAS
 *  fingerprint. The committed shape contains exact registry record
 *  ids+versions for the bound-device set of this hop — unrelated registry
 *  writes never invalidate the assembly. Bigints are decimal strings inside
 *  the committed canonical representation. */
import { jcsCanonical, keccak256Hex } from "../measurement/canonical";
import type { MeasurementEvidenceProvider, RegistryRecordVersionSnapshot, RegistrySnapshotBinding } from "./provider";

export interface RegistryFingerprintRecord {
  recordKind: "binding";
  recordId: string;
  registryVersion: string;
}

export interface RegistryFingerprint {
  registryVersion: string;
  deviceRefs: string[];
  records: RegistryFingerprintRecord[];
  digest: string;
}

const sortStrings = (values: Iterable<string>): string[] => [...new Set(values)].sort();

export function buildRegistryFingerprint(args: {
  registryVersion: bigint;
  deviceRefs: readonly string[];
  records: readonly RegistryRecordVersionSnapshot[];
}): RegistryFingerprint {
  const core = {
    registryVersion: args.registryVersion.toString(),
    deviceRefs: sortStrings(args.deviceRefs),
    records: args.records
      .map((record) => ({
        recordKind: record.recordKind,
        recordId: record.recordId,
        registryVersion: record.registryVersion.toString(),
      }))
      .sort((a, b) => {
        const kind = a.recordKind.localeCompare(b.recordKind);
        if (kind !== 0) return kind;
        return a.recordId.localeCompare(b.recordId);
      }),
  } satisfies Omit<RegistryFingerprint, "digest">;
  return { ...core, digest: keccak256Hex(jcsCanonical(core)) };
}

/** Read the exact registry record set for devices bound to this hop scope.
 *  The device set derives from registry bindings alone — never artifact or
 *  ingest self-description — so rows/devices outside the scope cannot widen
 *  the fingerprint. */
export async function captureRegistryFingerprint(args: {
  provider: Pick<MeasurementEvidenceProvider, "readRegistryRecordVersions">;
  bindings: readonly RegistrySnapshotBinding[];
  shipmentScope: { kind: "shipment" | "asset"; ref: string };
  registryVersion: bigint;
}): Promise<RegistryFingerprint> {
  const deviceRefs = [...new Set(
    args.bindings
      .filter((b) => b.scopeKind === args.shipmentScope.kind && b.scopeRef === args.shipmentScope.ref)
      .map((b) => b.canonicalDeviceRef),
  )].sort();
  const records = await args.provider.readRegistryRecordVersions({
    deviceRefs,
    asOfVersion: args.registryVersion,
  });
  return buildRegistryFingerprint({
    registryVersion: args.registryVersion,
    deviceRefs,
    records,
  });
}
