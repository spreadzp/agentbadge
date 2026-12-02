/** SLICE-240-1 (D-240-Q4/Q12): strict sequence + prevHash chain validation. */
import {
  MEASUREMENT_INGEST_DEFAULT_TENANT,
  type MeasurementIngestStore,
  type MeasurementSequenceKey,
} from "@agentbadge/database";

import { normalizeHex64 } from "./canonical";
import {
  MEASUREMENT_ERROR,
  type MeasurementObservationInput,
  type MeasurementRejection,
} from "./types";
import { rejectionOutcome } from "./outcome";

export type SequenceValidation =
  | { ok: true; latestAccepted: bigint | null }
  | { ok: false; outcome: { ok: false; rejection: MeasurementRejection } };

const gap = (expected: number, got: number) =>
  rejectionOutcome(
    MEASUREMENT_ERROR.SEQUENCE_GAP,
    `sequence gap: expected ${expected}, got ${got}`,
    { field: "sequenceNumber", expectedSequence: expected },
  );

const prevMismatch = (message: string) =>
  rejectionOutcome(MEASUREMENT_ERROR.PREVHASH_MISMATCH, message, {
    field: "previousRecordHash",
  });

/** Strict equality `lastAccepted + 1`; first accepted sequence is exactly 1.
 *  The predecessor is fetched by its content digest, not by loading the whole
 *  stream: REJECTED audit rows can grow over time and must never become an
 *  ingest-time memory/amplification surface. */
export async function validateSequenceChain(args: {
  observation: MeasurementObservationInput;
  measurementIngests: MeasurementIngestStore;
  sequenceKey: MeasurementSequenceKey;
}): Promise<SequenceValidation> {
  const { observation, measurementIngests, sequenceKey } = args;
  const latest = await measurementIngests.getLatestAcceptedSequence(sequenceKey);
  const expected = latest === null ? 1 : Number(latest) + 1;
  if (observation.sequenceNumber !== expected) {
    return {
      ok: false,
      outcome: gap(expected, observation.sequenceNumber),
    };
  }

  const prevHash = observation.previousRecordHash
    ? normalizeHex64(observation.previousRecordHash)
    : null;
  if (observation.sequenceNumber === 1) {
    if (prevHash !== null) {
      return {
        ok: false,
        outcome: prevMismatch("first sequence must not carry previousRecordHash"),
      };
    }
    return { ok: true, latestAccepted: latest };
  }

  if (!prevHash) {
    return {
      ok: false,
      outcome: prevMismatch("sequence greater than 1 requires previousRecordHash"),
    };
  }
  const predecessor = await measurementIngests.findAcceptedByArtifactDigest(prevHash);
  const expectedTenant = sequenceKey.tenant ?? MEASUREMENT_INGEST_DEFAULT_TENANT;
  if (
    !predecessor ||
    predecessor.tenant !== expectedTenant ||
    predecessor.canonicalDeviceRef !== sequenceKey.canonicalDeviceRef ||
    predecessor.property !== sequenceKey.property ||
    predecessor.sequenceNumber !== BigInt(observation.sequenceNumber - 1)
  ) {
    return {
      ok: false,
      outcome: prevMismatch(
        "previousRecordHash does not match the predecessor accepted artifact digest",
      ),
    };
  }
  return { ok: true, latestAccepted: latest };
}
