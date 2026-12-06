/**
 * SLICE-240-1 (D-240-Q14): measurement ingest contracts.
 *
 * Zod schemas here MIRROR packages/process-contracts/src/v1/measurement-observation.ts
 * (the server does not link the contracts package — D-235-12 convention,
 * same as process/asset and process/projections). Keep shapes in lockstep;
 * strict schemas reject extra fields, `receivedAt` can never appear inside
 * the immutable artifact.
 */
import { z } from "zod";

export const MEASUREMENT_OBSERVATION_SCHEMA_ID = "measurement-observation/1";
export const MEASUREMENT_ARTIFACT_KIND = "measurement-observation/1";

export const MEASUREMENT_PROPERTIES = [
  "weight",
  "temperature",
  "humidity",
  "pressure",
  "dimension",
  "other",
] as const;

export const TRUST_LEVELS = [
  "DECLARED",
  "SIGNED_DEVICE",
  "SECURE_DEVICE",
  "CALIBRATED_DEVICE",
  "INDEPENDENTLY_VERIFIED",
] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

const NAMESPACE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const REFERENCE_TYPE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ASSET_TYPE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const DIGEST_VALUE_RE = /^(0x)?[0-9a-fA-F]+$/;
const DECIMAL_STRING_RE = /^-?(0|[1-9]\d*)(\.\d+)?$/;
const HEX64_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const HEX_RE = /^(0x)?[0-9a-fA-F]+$/;

/** JSON strings with lone surrogates are not Unicode-well-formed input for
 *  RFC 8785 implementations and can throw inside canonicalization. Reject at
 *  the schema boundary instead of turning attacker input into a 500. */
export const isWellFormedUnicode = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
};
const WELL_FORMED_MESSAGE = "string must be Unicode well-formed";
const CONTROL_FREE_MESSAGE = "string must not contain C0/DEL control characters";
/** PostgreSQL text parameters/jsonb and downstream asset lookups are not safe
 *  carriers for raw control bytes. Canonical JSON could escape them, but they
 *  have no legitimate meaning in measurement units/reference values v1. */
export const isControlFreeUnicode = (value: string): boolean =>
  !/[\u0000-\u001f\u007f]/.test(value);

export const MeasurementExternalReferenceSchema = z
  .object({
    namespace: z.string().min(3).max(255).regex(NAMESPACE_RE),
    referenceType: z.string().min(1).max(64).regex(REFERENCE_TYPE_RE),
    value: z.string().min(1).max(512).refine(isWellFormedUnicode, WELL_FORMED_MESSAGE).refine(isControlFreeUnicode, CONTROL_FREE_MESSAGE),
  })
  .strict();
export type MeasurementExternalReference = z.infer<
  typeof MeasurementExternalReferenceSchema
>;

const dedupeRefs = (
  refs: MeasurementExternalReference[],
  ctx: z.RefinementCtx,
) => {
  const seen = new Set<string>();
  refs.forEach((r, i) => {
    const key = `${r.namespace}${r.referenceType}${r.value}`;
    if (seen.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["externalReferences", i],
        message: "duplicate external reference (namespace+referenceType+value)",
      });
    }
    seen.add(key);
  });
};

export const MeasurementAssetRefSchema = z
  .object({
    assetType: z.string().min(3).max(128).regex(ASSET_TYPE_RE),
    domain: z.string().min(1).max(64).regex(DOMAIN_RE),
    externalReferences: z
      .array(MeasurementExternalReferenceSchema)
      .min(1)
      .max(64),
    contentDigest: z
      .object({
        algorithm: z.string().min(1).max(32).refine(isWellFormedUnicode, WELL_FORMED_MESSAGE).refine(isControlFreeUnicode, CONTROL_FREE_MESSAGE),
        value: z.string().min(1).max(256).regex(DIGEST_VALUE_RE),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((v, ctx) => dedupeRefs(v.externalReferences, ctx));
export type MeasurementAssetRef = z.infer<typeof MeasurementAssetRefSchema>;

export const MeasurementDeviceRefSchema = z
  .object({
    type: z.enum(["HUMAN", "ORGANIZATION", "AI_AGENT", "DEVICE", "SERVICE", "SYSTEM"]),
    externalReferences: z
      .array(MeasurementExternalReferenceSchema)
      .min(1)
      .max(64),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.type !== "DEVICE") {
      ctx.addIssue({
        code: "custom",
        path: ["type"],
        message: 'deviceRef requires an ActorRef of type "DEVICE"',
      });
    }
    dedupeRefs(v.externalReferences, ctx);
  });

export const MeasurementSignatureSchema = z
  .object({
    scheme: z.string().min(1).max(64).refine(isWellFormedUnicode, WELL_FORMED_MESSAGE).refine(isControlFreeUnicode, CONTROL_FREE_MESSAGE),
    value: z.string().min(1).max(1024).regex(HEX_RE),
  })
  .strict();

/**
 * Mirror of MeasurementObservationSchema (process-contracts). `value` is a
 * decimal STRING end-to-end — numeric JSON values reject here at the schema
 * boundary (D-240-Q13). `signature` is part of the immutable artifact but
 * NOT of the signable payload (see canonical.ts).
 */
export const MeasurementObservationInputSchema = z
  .object({
    schema: z.literal(MEASUREMENT_OBSERVATION_SCHEMA_ID),
    subjectAssetRef: MeasurementAssetRefSchema,
    deviceRef: MeasurementDeviceRefSchema,
    property: z.enum(MEASUREMENT_PROPERTIES),
    value: z.string().min(1).max(64).regex(DECIMAL_STRING_RE),
    unit: z.string().min(1).max(64).refine(isWellFormedUnicode, WELL_FORMED_MESSAGE).refine(isControlFreeUnicode, CONTROL_FREE_MESSAGE),
    observedAt: z.iso.datetime({ offset: true }),
    // Server runtime hardening: JSON integers above the safe range cannot
    // participate in exact strict-sequence comparisons or response encoding.
    sequenceNumber: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    previousRecordHash: z.string().regex(HEX64_RE).optional(),
    signature: MeasurementSignatureSchema,
    trustLevel: z.enum(TRUST_LEVELS),
  })
  .strict()
  .superRefine((v, ctx) => {
    // Server runtime hardening: PostgreSQL timestamptz rejects year 0000 and
    // far-future/ancient declared device time is not meaningful for v1 physical
    // telemetry. This is validation, not clock truth — observedAt stays declared.
    const year = new Date(v.observedAt).getUTCFullYear();
    if (year < 2000 || year > 2100) {
      ctx.addIssue({
        code: "custom",
        path: ["observedAt"],
        message: "observedAt must be between years 2000 and 2100",
      });
    }
  });
export type MeasurementObservationInput = z.infer<
  typeof MeasurementObservationInputSchema
>;

/** Stable rejection codes (D-240-Q14) — every domain reject has its own code. */
export const MEASUREMENT_ERROR = {
  SCHEMA_INVALID: "MEASUREMENT_SCHEMA_INVALID",
  SIGNATURE_INVALID: "MEASUREMENT_SIGNATURE_INVALID",
  DEVICE_NOT_REGISTERED: "DEVICE_NOT_REGISTERED",
  DEVICE_SIGNER_MISMATCH: "DEVICE_SIGNER_MISMATCH",
  INVALID_TEMPORAL_CLAIM: "MEASUREMENT_INVALID_TEMPORAL_CLAIM",
  UNKNOWN_ASSET_REF: "UNKNOWN_ASSET_REF",
  SEQUENCE_GAP: "MEASUREMENT_SEQUENCE_GAP",
  PREVHASH_MISMATCH: "MEASUREMENT_PREVHASH_MISMATCH",
  ARTIFACT_CONFLICT: "MEASUREMENT_ARTIFACT_CONFLICT",
  INGEST_CONFLICT: "MEASUREMENT_INGEST_CONFLICT",
} as const;
export type MeasurementErrorCode =
  (typeof MEASUREMENT_ERROR)[keyof typeof MEASUREMENT_ERROR];

export interface MeasurementRejection {
  code: MeasurementErrorCode;
  message: string;
  field?: string;
  /** SEQUENCE_GAP detail — the sequence the server expected. */
  expectedSequence?: number;
}

export interface MeasurementAcceptance {
  ok: true;
  /** true when the artifact digest was already accepted — idempotent replay. */
  duplicate: boolean;
  ingestId: string;
  artifactDigest: string;
  sequenceNumber: number;
  declaredTrustLevel: TrustLevel;
  assessedTrustLevel: TrustLevel;
  observedAt: string;
  receivedAt: string;
}

export type MeasurementIngestResult =
  | MeasurementAcceptance
  | { ok: false; rejection: MeasurementRejection };
