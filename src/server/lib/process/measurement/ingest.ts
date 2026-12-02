/**
 * SLICE-240-1 (D-240-Q1..Q5/Q10..Q15): MeasurementObservation ingest service.
 *
 * Pure service with injected stores/config — no Hono coupling; the route only
 * does transport auth + HTTP mapping. Validation order is decided: schema →
 * signature → registry → dedupe → sequence (D-240-Q4). Domain validation
 * completes before writes. The write phase first stores idempotent content
 * (an Artifact row is factual content, not accepted state), then inserts the
 * ACCEPTED row under the database CAS guard. A lost CAS race is re-read and
 * mapped to duplicate/sequence-gap — never a generic 500.
 *
 * Trust is assessed once at ingest (D-240-Q6) by the SLICE-240-2 ladder and
 * persisted immutably in assessedTrustLevel. Sender-declared trustLevel is
 * audit data, never evidence of physical accuracy or an assessment input.
 */
import { randomUUID } from "node:crypto";

import type { ArtifactStore, MeasurementIngestStore } from "@agentbadge/database";

import type { DeviceTrustRecord } from "../../../../config/device-trust";
import { subjectAssetExists } from "./asset-resolution";
import {
  jcsCanonical,
  measurementArtifactCanonicalJson,
  measurementArtifactHash,
} from "./canonical";
import {
  acceptanceFromRow,
  rejectionOutcome,
  rejectWithAudit,
} from "./outcome";
import { lookupDevice } from "./registry";
import { validateObservationSignature } from "./signature";
import { assessTrust } from "./trust";
import { validateSequenceChain } from "./sequence";
import {
  MEASUREMENT_ARTIFACT_KIND,
  MEASUREMENT_ERROR,
  MeasurementObservationInputSchema,
  type MeasurementIngestResult,
  type MeasurementObservationInput,
  type MeasurementRejection,
} from "./types";

/** Narrow asset-resolution port — strict findByRef only (D-240-Q5). */
export interface MeasurementAssetResolver {
  findByRef(ref: {
    tenant?: string;
    namespace: string;
    referenceType: string;
    value: string;
  }): Promise<{ id: string; domain: string; assetType: string } | null>;
}

export interface MeasurementIngestDeps {
  artifacts: ArtifactStore;
  measurementIngests: MeasurementIngestStore;
  assets: MeasurementAssetResolver;
  registry: readonly DeviceTrustRecord[];
  tenant?: string;
  now?: () => Date;
}

export interface MeasurementIngestContext {
  /** Lowercased HTTP X-Wallet — already bound to the recovered HTTP signer
   *  by the transport middleware; service binds BOTH to the device key. */
  httpWallet: string;
  /** Optional transport fingerprints for bounded rejection forensics. */
  rawBodySha256?: string;
  rawBodyBytes?: number;
}

type RejectOutcome = { ok: false; rejection: MeasurementRejection };

export async function ingestMeasurement(
  rawInput: unknown,
  ctx: MeasurementIngestContext,
  deps: MeasurementIngestDeps,
): Promise<MeasurementIngestResult> {
  const reject = async (args: {
    outcome: RejectOutcome;
    observation?: MeasurementObservationInput;
    artifactDigest?: string | null;
    streamCanonicalDeviceRef?: string | null;
  }): Promise<RejectOutcome> => {
    try {
      await rejectWithAudit({
        deps,
        input: rawInput,
        outcome: args.outcome,
        observation: args.observation,
        artifactDigest: args.artifactDigest,
        streamCanonicalDeviceRef: args.streamCanonicalDeviceRef,
        ctx,
      });
    } catch {
      // Audit is forensic evidence, not a correctness precondition; audit
      // failure must never convert a deterministic rejection into a 500.
    }
    return args.outcome;
  };

  // ─── 1. schema (strict; numeric value/receivedAt impossible) ────
  const parsed = MeasurementObservationInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return reject({
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.SCHEMA_INVALID,
        `observation failed schema validation: ${first?.path.join(".") ?? ""} ${first?.message ?? "invalid"}`,
        { field: first?.path.join(".") || undefined },
      ),
    });
  }
  const observation = parsed.data;
  let canonicalJson: string;
  let artifactHash: `0x${string}`;
  try {
    canonicalJson = measurementArtifactCanonicalJson(observation);
    artifactHash = measurementArtifactHash(observation);
  } catch {
    return reject({
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.SCHEMA_INVALID,
        "observation cannot be RFC 8785 canonicalized",
      ),
    });
  }

  // ─── 2. signature — EIP-191 personal_sign over JCS(unsigned) ────
  const signature = await validateObservationSignature(observation);
  if (!signature.ok) {
    return reject({
      outcome: signature.outcome,
      observation,
      artifactDigest: artifactHash,
    });
  }

  // ─── 3. registry — registered device + one-key binding (Q15) ───
  const hit = lookupDevice(deps.registry, observation.deviceRef);
  if (!hit) {
    return reject({
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.DEVICE_NOT_REGISTERED,
        "deviceRef is not in the version-controlled device registry (or lacks exactly one eip155 address reference)",
        { field: "deviceRef" },
      ),
      observation,
      artifactDigest: artifactHash,
    });
  }
  const bound = hit.signingAddress;
  if (signature.signer !== bound || ctx.httpWallet.toLowerCase() !== bound) {
    return reject({
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.DEVICE_SIGNER_MISMATCH,
        "signer binding failed: HTTP wallet, observation signer and registry address must be one device key",
        { field: "signature" },
      ),
      observation,
      artifactDigest: artifactHash,
    });
  }

  // Registry-canonical stream identity: strict set equality means this input
  // IS the registered device; input array order cannot split the stream.
  const canonicalDeviceRef = jcsCanonical(hit.record.deviceRef);
  const sequenceKey = {
    tenant: deps.tenant,
    canonicalDeviceRef,
    property: observation.property,
  };

  // ─── 4. dedupe — accepted digest replay is idempotent ───────────
  const existing = await deps.measurementIngests.findAcceptedByArtifactDigest(
    artifactHash,
  );
  if (existing) return acceptanceFromRow(existing, true);

  // ─── asset resolution (D-240-Q5) — strict, before sequence ─────
  if (!(await subjectAssetExists(deps.assets, observation.subjectAssetRef, deps.tenant))) {
    return reject({
      outcome: rejectionOutcome(
        MEASUREMENT_ERROR.UNKNOWN_ASSET_REF,
        "subjectAssetRef does not resolve to any registered asset",
        { field: "subjectAssetRef" },
      ),
      observation,
      artifactDigest: artifactHash,
      streamCanonicalDeviceRef: canonicalDeviceRef,
    });
  }

  // ─── 5. sequence — strict lastAccepted+1, first = 1 (Q12) ──────
  const sequence = await validateSequenceChain({
    observation,
    measurementIngests: deps.measurementIngests,
    sequenceKey,
  });
  if (!sequence.ok) {
    // A concurrent retry can lose the dedupe check before the winner commits
    // and then look like a gap/prev mismatch. Re-check digest before auditing
    // it as a rejection: an accepted observation must remain idempotent.
    const winner = await deps.measurementIngests.findAcceptedByArtifactDigest(
      artifactHash,
    );
    if (winner) return acceptanceFromRow(winner, true);
    return reject({
      outcome: sequence.outcome,
      observation,
      artifactDigest: artifactHash,
      streamCanonicalDeviceRef: canonicalDeviceRef,
    });
  }

  // ─── writes — artifact content first, then CAS-guarded ingest ──
  try {
    await deps.artifacts.putArtifact({
      digest: artifactHash,
      kind: MEASUREMENT_ARTIFACT_KIND,
      canonicalJson,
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

  const receivedAtDate = deps.now?.() ?? new Date();
  const assessedTrustLevel = assessTrust(observation, hit.record, receivedAtDate);
  const receivedAt = receivedAtDate.toISOString();
  try {
    const row = await deps.measurementIngests.insertMeasurementIngest(
      {
        ingestId: `mi_${randomUUID()}`,
        artifactDigest: artifactHash,
        tenant: deps.tenant,
        canonicalDeviceRef,
        property: observation.property,
        sequenceNumber: BigInt(observation.sequenceNumber),
        observedAt: observation.observedAt,
        receivedAt,
        declaredTrustLevel: observation.trustLevel,
        assessedTrustLevel,
        status: "ACCEPTED",
        payload: null,
      },
      { expectedLatestAcceptedSequence: sequence.latestAccepted },
    );
    return acceptanceFromRow(row, false);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "MEASUREMENT_ARTIFACT_CONFLICT") {
      const winner = await deps.measurementIngests.findAcceptedByArtifactDigest(
        artifactHash,
      );
      if (winner) return acceptanceFromRow(winner, true);
      return reject({
        outcome: rejectionOutcome(
          MEASUREMENT_ERROR.ARTIFACT_CONFLICT,
          "conflicting accepted artifact digest",
        ),
        observation,
        artifactDigest: artifactHash,
        streamCanonicalDeviceRef: canonicalDeviceRef,
      });
    }
    if (code === "MEASUREMENT_SEQUENCE_CONFLICT") {
      const fresh = await deps.measurementIngests.getLatestAcceptedSequence(sequenceKey);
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
