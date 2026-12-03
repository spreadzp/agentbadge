/**
 * SLICE-240-5: shipment replay measurement projection.
 *
 * Read-side enrichment only: temperature EvidenceRefs already present in
 * custody handoff payloads are resolved through the generic artifact store
 * and the accepted measurement-ingest row. The vitrine shows artifact
 * integrity/ingest verification status honestly; it never upgrades an
 * evidence link into a physical-truth claim and never exposes internal ids.
 */
import type {
  ArtifactStore,
  MeasurementIngestStore,
} from "@agentbadge/database";

import {
  measurementArtifactHash,
} from "../../process/measurement/canonical";
import {
  MeasurementObservationInputSchema,
  type MeasurementObservationInput,
} from "../../process/measurement/types";
import type { ReplayAssetRef } from "./replay-types";
import type { ReplayHop, ReplayMeasurement } from "./replay-types";

interface ReplayMeasurementDeps {
  artifacts: ArtifactStore;
  measurementIngests: MeasurementIngestStore;
}

const artifactUri = (digest: string): string => `/api/v1/artifacts/${digest}`;

const publicAssetRef = (
  assetRef: MeasurementObservationInput["subjectAssetRef"],
): ReplayAssetRef => ({
  assetType: assetRef.assetType,
  domain: assetRef.domain,
  externalReferences: assetRef.externalReferences.map((ref) => ({
    namespace: ref.namespace,
    referenceType: ref.referenceType,
    value: ref.value,
  })),
});

const referencesShipment = (
  assetRef: MeasurementObservationInput["subjectAssetRef"],
  shipmentId: string,
): boolean =>
  assetRef.externalReferences.some(
    (ref) =>
      ref.namespace === "agentbadge:supply-chain" &&
      ref.referenceType === "shipment" &&
      ref.value === shipmentId,
  );

const testMarkerOf = (
  observation: MeasurementObservationInput,
  shipmentId: string,
): "DEVIN-TEST" | undefined => {
  const serial = observation.deviceRef.externalReferences.find(
    (ref) => ref.referenceType === "serial",
  )?.value;
  return shipmentId.startsWith("devin-test-") || serial?.startsWith("devin-test-")
    ? "DEVIN-TEST"
    : undefined;
};

function sortMeasurements(rows: ReplayMeasurement[]): ReplayMeasurement[] {
  return rows.sort((a, b) => {
    const sa = a.sequenceNumber ?? Number.MAX_SAFE_INTEGER;
    const sb = b.sequenceNumber ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return a.artifactDigest.localeCompare(b.artifactDigest);
  });
}

/** Resolve temperature custody evidence into public measurement rows.
 *  Dedupe is by artifact digest because the same evidence link may be carried
 *  by more than one custody projection; the first hopIndex remains the
 *  transition linkage shown publicly. */
export async function shipmentReplayMeasurements(args: {
  shipmentId: string;
  hops: readonly ReplayHop[];
  deps: ReplayMeasurementDeps;
}): Promise<ReplayMeasurement[]> {
  const rows: ReplayMeasurement[] = [];
  const seen = new Set<string>();

  for (const hop of args.hops) {
    for (const evidence of hop.evidence ?? []) {
      if (evidence.type !== "temperature") continue;
      const digest = evidence.hash.toLowerCase();
      if (seen.has(digest)) continue;
      seen.add(digest);
      const base: ReplayMeasurement = {
        artifactDigest: digest,
        artifactUri: artifactUri(digest),
        ...(hop.index !== undefined ? { hopIndex: hop.index } : {}),
        verificationStatus: "artifact-missing",
      };

      let artifact;
      try {
        artifact = await args.deps.artifacts.getArtifact(digest);
      } catch {
        rows.push({ ...base, verificationStatus: "artifact-read-error" });
        continue;
      }
      if (!artifact || artifact.kind !== "measurement-observation/1") {
        rows.push(base);
        continue;
      }

      let observation: MeasurementObservationInput;
      try {
        observation = MeasurementObservationInputSchema.parse(
          JSON.parse(artifact.canonicalJson),
        );
      } catch {
        rows.push({ ...base, verificationStatus: "artifact-invalid" });
        continue;
      }

      const marker = testMarkerOf(observation, args.shipmentId);
      const enriched: ReplayMeasurement = {
        ...base,
        property: observation.property,
        value: observation.value,
        unit: observation.unit,
        observedAt: observation.observedAt,
        subjectAssetRef: publicAssetRef(observation.subjectAssetRef),
        ...(marker !== undefined ? { testDataMarker: marker } : {}),
      };

      if (measurementArtifactHash(observation) !== digest) {
        rows.push({ ...enriched, verificationStatus: "artifact-digest-mismatch" });
        continue;
      }

      let accepted;
      try {
        accepted = await args.deps.measurementIngests.findAcceptedByArtifactDigest(digest);
      } catch {
        rows.push({ ...enriched, verificationStatus: "artifact-read-error" });
        continue;
      }
      if (!accepted) {
        rows.push({ ...enriched, verificationStatus: "accepted-ingest-missing" });
        continue;
      }

      const withIngest: ReplayMeasurement = {
        ...enriched,
        sequenceNumber: Number(accepted.sequenceNumber),
        ...(accepted.declaredTrustLevel !== null
          ? { declaredTrustLevel: accepted.declaredTrustLevel }
          : {}),
        ...(accepted.assessedTrustLevel !== null
          ? { assessedTrustLevel: accepted.assessedTrustLevel }
          : {}),
      };
      if (!referencesShipment(observation.subjectAssetRef, args.shipmentId)) {
        rows.push({ ...withIngest, verificationStatus: "asset-ref-mismatch" });
        continue;
      }
      rows.push({
        ...withIngest,
        verificationStatus: "verified-artifact-and-accepted-ingest",
      });
    }
  }
  return sortMeasurements(rows);
}
