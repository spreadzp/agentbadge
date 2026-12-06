/**
 * SLICE-240-1 write phase, extracted from ingest.ts: artifact content first
 * (idempotent factual content), then the CAS-guarded ACCEPTED insert. A lost
 * CAS race is re-read and mapped to duplicate/sequence-gap — never a 500.
 */
import { randomUUID } from "node:crypto";

import type { ArtifactStore, MeasurementIngestStore } from "@agentbadge/database";

import type { DeviceTrustRecord } from "../../../../config/device-trust";

import { acceptanceFromRow, rejectionOutcome } from "./outcome";
import { assessTrust } from "./trust";
import {
  MEASUREMENT_ARTIFACT_KIND,
  MEASUREMENT_ERROR,
  type MeasurementIngestResult,
  type MeasurementObservationInput,
} from "./types";

export interface AcceptedWriteArgs {
  artifacts: ArtifactStore;
  measurementIngests: MeasurementIngestStore;
  tenant?: string;
  record: DeviceTrustRecord;
  observation: MeasurementObservationInput;
  artifactHash: string;
  canonicalJson: string;
  canonicalDeviceRef: string;
  sequenceKey: Parameters<MeasurementIngestStore["getLatestAcceptedSequence"]>[0];
  latestAccepted: bigint | null;
  receivedAtDate: Date;
  reject: (args: {
    outcome: { ok: false; rejection: never };
    observation?: MeasurementObservationInput;
    artifactDigest?: string | null;
    streamCanonicalDeviceRef?: string | null;
  }) => Promise<MeasurementIngestResult>;
}

export async function writeAcceptedMeasurement(
  args: AcceptedWriteArgs,
): Promise<MeasurementIngestResult> {
  const { observation, artifactHash, canonicalDeviceRef, sequenceKey } = args;
  const reject = args.reject as (a: {
    outcome: { ok: false; rejection: import("./types").MeasurementRejection };
    observation?: MeasurementObservationInput;
    artifactDigest?: string | null;
    streamCanonicalDeviceRef?: string | null;
  }) => Promise<MeasurementIngestResult>;
  try {
    await args.artifacts.putArtifact({
      digest: artifactHash,
      kind: MEASUREMENT_ARTIFACT_KIND,
      canonicalJson: args.canonicalJson,
    });
  } catch (err) {
    if ((err as { code?: string }).code !== "ARTIFACT_CONFLICT") throw err;
    return reject({
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.ARTIFACT_CONFLICT,
        "artifact digest already exists with different immutable content",
      ),
      observation,
      artifactDigest: artifactHash,
      streamCanonicalDeviceRef: canonicalDeviceRef,
    });
  }

  const assessedTrustLevel = assessTrust(observation, args.record, args.receivedAtDate);
  try {
    const row = await args.measurementIngests.insertMeasurementIngest(
      {
        ingestId: `mi_${randomUUID()}`,
        artifactDigest: artifactHash,
        tenant: args.tenant,
        canonicalDeviceRef,
        property: observation.property,
        sequenceNumber: BigInt(observation.sequenceNumber),
        observedAt: observation.observedAt,
        receivedAt: args.receivedAtDate.toISOString(),
        declaredTrustLevel: observation.trustLevel,
        assessedTrustLevel,
        signatureVerdict: "VALID",
        bindingVerdict: "VALID",
        temporalVerdict: "VALID",
        status: "ACCEPTED",
        payload: null,
      },
      { expectedLatestAcceptedSequence: args.latestAccepted },
    );
    return acceptanceFromRow(row, false);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "MEASUREMENT_ARTIFACT_CONFLICT") {
      const winner = await args.measurementIngests.findAcceptedByArtifactDigest(artifactHash);
      if (winner) return acceptanceFromRow(winner, true);
      return reject({
        outcome: rejectionOutcome(MEASUREMENT_ERROR.ARTIFACT_CONFLICT, "conflicting accepted artifact digest"),
        observation,
        artifactDigest: artifactHash,
        streamCanonicalDeviceRef: canonicalDeviceRef,
      });
    }
    if (code === "MEASUREMENT_SEQUENCE_CONFLICT") {
      const fresh = await args.measurementIngests.getLatestAcceptedSequence(sequenceKey);
      const expected = fresh === null ? 1 : Number(fresh) + 1;
      return reject({
        outcome: rejectionOutcome(
          MEASUREMENT_ERROR.SEQUENCE_GAP,
          `sequence conflict: a concurrent accepted write landed first; expected sequence is now ${expected}`,
          { field: "sequenceNumber", expectedSequence: expected },
        ),
        observation,
        artifactDigest: artifactHash,
        streamCanonicalDeviceRef: canonicalDeviceRef,
      });
    }
    if (code === "MEASUREMENT_INGEST_CONFLICT") {
      return reject({
        outcome: rejectionOutcome(MEASUREMENT_ERROR.INGEST_CONFLICT, "ingest id conflict"),
        observation,
        artifactDigest: artifactHash,
        streamCanonicalDeviceRef: canonicalDeviceRef,
      });
    }
    throw err;
  }
}
