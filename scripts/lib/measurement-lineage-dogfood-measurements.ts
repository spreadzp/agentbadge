/** Measurement-device, signing, ingest and evidence helpers for SLICE-240-5. */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { EvidenceRefWrite } from "@agentbadge/econ-events";
import {
  DEVICE_REGISTRY,
  deriveDeviceSigningAddress,
  type DeviceTrustRecord,
} from "../../src/config/device-trust";
import type { shipmentAssetRef } from "../../src/server/lib/process/adapters/helpers";
import {
  jcsCanonical,
  measurementArtifactCanonicalJson,
  measurementArtifactHash,
} from "../../src/server/lib/process/measurement/canonical";
import {
  ingestMeasurement,
  type MeasurementIngestDeps,
} from "../../src/server/lib/process/measurement/ingest";
import {
  measurementToEvidenceRef,
  toEconEvidenceRef,
} from "../../src/server/lib/process/measurement/evidence";
import {
  MeasurementObservationInputSchema,
  type MeasurementObservationInput,
} from "../../src/server/lib/process/measurement/types";
import type { EvidenceRef } from "../../src/server/lib/process-runtime/types";
import { fail } from "./measurement-lineage-dogfood-common";

export const MEASUREMENT_SERIAL = "devin-test-240-synthetic-temp-01";
export const MEASUREMENT_PROPERTY = "temperature" as const;
export const MEASUREMENT_UNIT = "Cel";

export interface MeasurementDeviceRun {
  account: ReturnType<typeof privateKeyToAccount>;
  record: DeviceTrustRecord;
  ephemeralLocalKey: boolean;
}

function measurementDeviceRefFor(address: string): MeasurementObservationInput["deviceRef"] {
  return {
    type: "DEVICE",
    externalReferences: [
      {
        namespace: "eip155:5042002",
        referenceType: "address",
        value: address,
      },
      {
        namespace: "agentbadge:supply-chain",
        referenceType: "serial",
        value: MEASUREMENT_SERIAL,
      },
    ],
  };
}

/** Local mode uses an ephemeral key so no private key material enters git or
 *  test output. Live mode uses the reviewed registry entry and requires the
 *  dedicated secret; the script never prints the key. */
export function measurementDeviceRun(local: boolean): MeasurementDeviceRun {
  if (local) {
    const account = privateKeyToAccount(generatePrivateKey());
    const deviceRef = measurementDeviceRefFor(account.address);
    return {
      account,
      record: {
        deviceClass: "devin-test-synthetic-sensor",
        maxBackwardSkewMs: 5 * 60 * 1000,
        deviceRef,
        note: "ephemeral local DEVIN-TEST measurement device; synthetic/no real hardware",
      },
      ephemeralLocalKey: true,
    };
  }
  const key = process.env.DEVIN_TEST_MEASUREMENT_DEVICE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    fail("DEVIN_TEST_MEASUREMENT_DEVICE_KEY missing or malformed — required for live measurement signing");
  }
  const account = privateKeyToAccount(key as `0x${string}`);
  const record = DEVICE_REGISTRY.find((r) =>
    r.deviceRef.externalReferences.some(
      (ref) => ref.referenceType === "serial" && ref.value === MEASUREMENT_SERIAL,
    ),
  );
  if (!record) fail("synthetic DEVIN-TEST measurement device is missing from DEVICE_REGISTRY");
  const bound = deriveDeviceSigningAddress(record.deviceRef);
  if (!bound || bound !== account.address.toLowerCase()) {
    fail("DEVIN_TEST_MEASUREMENT_DEVICE_KEY does not match the reviewed registry address");
  }
  return { account, record, ephemeralLocalKey: false };
}

export interface MeasurementReportEntry {
  shipmentId: string;
  assetRef: MeasurementObservationInput["subjectAssetRef"];
  sequenceNumber: number;
  previousRecordHash?: string;
  observedAt: string;
  value: string;
  unit: string;
  ingestId: string;
  artifactDigest: string;
  artifactUri: string;
  declaredTrustLevel: string;
  assessedTrustLevel: string;
  verificationStatus: string;
  evidenceRebuildBitStable: boolean;
  canonicalEvidenceRef: EvidenceRef;
  econEvidenceRef: EvidenceRefWrite;
}

export const measurementAssetRef = (
  assetRef: ReturnType<typeof shipmentAssetRef>,
): MeasurementObservationInput["subjectAssetRef"] => ({
  assetType: assetRef.assetType,
  domain: assetRef.domain,
  externalReferences: assetRef.externalReferences.map((ref) => ({ ...ref })),
});

const publicArtifactUri = (digest: string): string => {
  const base = (process.env.PUBLIC_BASE_URL ?? "https://agent-passport-hedera.fly.dev").replace(/\/+$/, "");
  return `${base}/api/v1/artifacts/${digest}`;
};

export async function measurementStreamState(
  deps: MeasurementIngestDeps,
  record: DeviceTrustRecord,
): Promise<{ nextSequence: number; previousRecordHash?: string }> {
  const key = {
    canonicalDeviceRef: jcsCanonical(record.deviceRef),
    property: MEASUREMENT_PROPERTY,
  };
  const rows = await deps.measurementIngests.listBySequenceKey(key);
  let latest: bigint | null = null;
  let previousRecordHash: string | undefined;
  for (const row of rows) {
    if (row.status !== "ACCEPTED" || row.sequenceNumber === null) continue;
    if (latest === null || row.sequenceNumber > latest) {
      latest = row.sequenceNumber;
      previousRecordHash = row.artifactDigest ?? undefined;
    }
  }
  return {
    nextSequence: latest === null ? 1 : Number(latest) + 1,
    ...(previousRecordHash !== undefined ? { previousRecordHash } : {}),
  };
}

export async function ingestOneMeasurement(args: {
  deps: MeasurementIngestDeps;
  account: ReturnType<typeof privateKeyToAccount>;
  record: DeviceTrustRecord;
  assetRef: MeasurementObservationInput["subjectAssetRef"];
  shipmentId: string;
  sequenceNumber: number;
  previousRecordHash?: string;
  observedAt: string;
  value: string;
}): Promise<MeasurementReportEntry> {
  const unsigned: Omit<MeasurementObservationInput, "signature"> = {
    schema: "measurement-observation/1",
    subjectAssetRef: args.assetRef,
    deviceRef: args.record.deviceRef,
    property: MEASUREMENT_PROPERTY,
    value: args.value,
    unit: MEASUREMENT_UNIT,
    observedAt: args.observedAt,
    sequenceNumber: args.sequenceNumber,
    ...(args.previousRecordHash !== undefined
      ? { previousRecordHash: args.previousRecordHash }
      : {}),
    trustLevel: "DECLARED",
  };
  const signature = await args.account.signMessage({ message: jcsCanonical(unsigned) });
  const observation: MeasurementObservationInput = {
    ...unsigned,
    signature: { scheme: "eip191", value: signature },
  };
  const result = await ingestMeasurement(
    observation,
    { httpWallet: args.account.address },
    args.deps,
  );
  if (!result.ok) {
    fail(`measurement ingest ${args.shipmentId}#${args.sequenceNumber}: ${result.rejection.code} ${result.rejection.message}`);
  }
  if (result.sequenceNumber !== args.sequenceNumber) {
    fail(`measurement ingest sequence echo mismatch for ${args.shipmentId}`);
  }

  const artifact = await args.deps.artifacts.getArtifact(result.artifactDigest);
  if (!artifact) fail(`accepted measurement artifact missing: ${result.artifactDigest}`);
  const reparsed = MeasurementObservationInputSchema.parse(JSON.parse(artifact.canonicalJson));
  if (measurementArtifactHash(reparsed) !== result.artifactDigest) {
    fail(`artifact reread digest mismatch: ${result.artifactDigest}`);
  }
  if (artifact.canonicalJson !== measurementArtifactCanonicalJson(observation)) {
    fail(`artifact canonical bytes differ from submitted observation: ${result.artifactDigest}`);
  }
  const artifactUri = publicArtifactUri(result.artifactDigest);
  const canonicalEvidenceRef = measurementToEvidenceRef(reparsed, result.artifactDigest, artifactUri);
  const econ = toEconEvidenceRef(reparsed, result.artifactDigest, artifactUri, args.record, {
    label: "DEVIN-TEST synthetic temperature sensor",
  });
  if (!econ.supported) fail(`temperature measurement evidence unsupported: ${econ.message}`);
  const rebuilt = measurementToEvidenceRef(
    MeasurementObservationInputSchema.parse(JSON.parse(artifact.canonicalJson)),
    result.artifactDigest,
    artifactUri,
  );
  const evidenceRebuildBitStable = jcsCanonical(canonicalEvidenceRef) === jcsCanonical(rebuilt);
  if (!evidenceRebuildBitStable) fail(`measurement evidence rebuild not bit-stable: ${result.artifactDigest}`);

  return {
    shipmentId: args.shipmentId,
    assetRef: args.assetRef,
    sequenceNumber: args.sequenceNumber,
    ...(args.previousRecordHash !== undefined
      ? { previousRecordHash: args.previousRecordHash }
      : {}),
    observedAt: args.observedAt,
    value: args.value,
    unit: MEASUREMENT_UNIT,
    ingestId: result.ingestId,
    artifactDigest: result.artifactDigest,
    artifactUri,
    declaredTrustLevel: result.declaredTrustLevel,
    assessedTrustLevel: result.assessedTrustLevel,
    verificationStatus: "artifact-reread-pass",
    evidenceRebuildBitStable,
    canonicalEvidenceRef,
    econEvidenceRef: econ.evidence,
  };
}
