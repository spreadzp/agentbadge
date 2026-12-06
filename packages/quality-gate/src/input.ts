import { z } from "zod";
import { DECIMAL_STRING_RE, normalizeDecimalString } from "./decimal";

export class GateInputValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`GateInput invalid: ${issues.join("; ")}`);
    this.name = "GateInputValidationError";
    this.issues = issues;
  }
}

export class GatePolicyValidationError extends Error {
  constructor(message: string) {
    super(`Gate policy invalid: ${message}`);
    this.name = "GatePolicyValidationError";
  }
}

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isoUtc = z
  .string()
  .regex(ISO_UTC_RE, "timestamp must be ISO-8601 UTC with Z suffix")
  .refine((v) => {
    if (!ISO_UTC_RE.test(v)) return true; // regex issue reported separately
    const ms = Date.parse(v);
    if (!Number.isFinite(ms)) return false;
    // roundtrip day/month/hour components — Date.parse alone normalizes
    // some impossible dates instead of rejecting them
    const d = new Date(ms);
    const [datePart, timePart] = v.split("T");
    const [y, mo, da] = datePart.split("-").map(Number);
    const [h, mi] = timePart.split(":").map(Number);
    return (
      d.getUTCFullYear() === y &&
      d.getUTCMonth() + 1 === mo &&
      d.getUTCDate() === da &&
      d.getUTCHours() === h &&
      d.getUTCMinutes() === mi
    );
  }, "timestamp must be a real calendar UTC instant");

const decimalString = z
  .string()
  .regex(DECIMAL_STRING_RE, "decimal must be a canonical decimal string")
  .max(64)
  .transform((v) => normalizeDecimalString(v));

const boundedId = z.string().min(1).max(256);
const boundedText = z.string().min(1).max(1024);

const VERIFICATION_KINDS = [
  "integrity",
  "signature",
  "provenance",
  "schema",
  "methodology",
  "source_trust",
] as const;

const VERIFICATION_OUTCOMES = ["verified", "failed", "unavailable", "not_checked"] as const;

const SubjectSchema = z
  .object({
    subjectType: boundedId,
    subjectId: boundedId,
    subjectVersion: boundedId.optional(),
    context: z.record(z.string().max(64), z.string().max(256)).optional(),
  })
  .strict();

const ConstraintSchema = z
  .object({
    constraintId: boundedId,
    dimension: boundedId,
    property: boundedId,
    unit: z.string().min(1).max(32),
    min: decimalString.optional(),
    max: decimalString.optional(),
    methodology: boundedId.optional(),
    maxAgeMs: z.number().int().min(0).max(31_536_000_000).optional(),
    requiredVerifications: z.array(z.enum(VERIFICATION_KINDS)).min(1).max(8),
    onViolation: z.enum(["reject", "dispute", "hold"]),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.min === undefined && c.max === undefined) {
      ctx.addIssue({ code: "custom", path: ["min"], message: "constraint must define min and/or max" });
    }
  });

const PolicySchema = z
  .object({
    policyVersion: boundedId,
    rulesVersion: boundedId,
    constraints: z.array(ConstraintSchema).max(64),
    requiredDimensions: z.array(boundedId).max(32),
  })
  .strict();

const MeasurementSchema = z
  .object({
    measurementId: boundedId,
    subjectId: boundedId,
    dimension: boundedId,
    property: boundedId,
    value: decimalString,
    unit: z.string().min(1).max(32),
    method: boundedId,
    measuredAt: isoUtc,
    source: z
      .object({
        sourceId: boundedId,
        sourceClass: boundedId,
      })
      .strict(),
    artifact: z
      .object({
        artifactRef: boundedText,
        contentDigest: boundedId.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const VerificationFactSchema = z
  .object({
    factId: boundedId,
    measurementId: boundedId,
    kind: z.enum(VERIFICATION_KINDS),
    outcome: z.enum(VERIFICATION_OUTCOMES),
    verifierId: boundedId.optional(),
    detail: z.string().max(512).optional(),
  })
  .strict();

const DisputeFactSchema = z
  .object({
    disputeId: boundedId,
    subjectId: boundedId,
    dimension: boundedId.optional(),
    status: z.enum(["active", "resolved"]),
    resolutionRef: boundedId.optional(),
    disputeType: boundedId,
    actor: boundedId,
  })
  .strict();


export const UNRESOLVED_REASONS = [
  "artifact_missing",
  "artifact_invalid",
  "artifact_digest_mismatch",
  "unsupported_schema",
  "methodology_mismatch",
  "resolution_incomplete",
] as const;
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];

const INGEST_SEQ_RE = /^(0|[1-9]\d*)$/;

/** Core amendment (SLICE-244-3 R4): unresolved authoritative evidence.
 *  The closed enum IS the semantics — no caller-controlled severity or
 *  blocking flags. Any item blocks RELEASE globally; never proves violation;
 *  never overrides REJECT/DISPUTED. */
const UnresolvedEvidenceItemSchema = z
  .object({
    unresolvedId: boundedId,
    ingestRowId: boundedId.optional(),
    ingestSeq: z.string().regex(INGEST_SEQ_RE).max(32).optional(),
    artifactRef: boundedText.optional(),
    contentDigest: boundedId.optional(),
    canonicalDeviceRef: boundedText.optional(),
    subjectAssetRef: boundedText.optional(),
    rowProperty: boundedId.optional(),
    reason: z.enum(UNRESOLVED_REASONS),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.ingestRowId !== undefined) {
      const expected = `unres:${item.ingestRowId}:${item.reason}`;
      if (item.unresolvedId !== expected) {
        ctx.addIssue({
          code: "custom",
          path: ["unresolvedId"],
          message: `unresolvedId must be ${expected} when ingestRowId is present`,
        });
      }
    } else if (!item.unresolvedId.endsWith(`:${item.reason}`)) {
      ctx.addIssue({
        code: "custom",
        path: ["unresolvedId"],
        message: "unresolvedId must end with the reason suffix",
      });
    }
  });
export type UnresolvedEvidenceItem = z.infer<typeof UnresolvedEvidenceItemSchema>;

export const GateInputSchema = z
  .object({
    gateInputSchemaVersion: z.literal("1"),
    subject: SubjectSchema,
    policy: PolicySchema,
    evaluationAt: isoUtc,
    measurements: z.array(MeasurementSchema).max(256),
    verificationFacts: z.array(VerificationFactSchema).max(1024),
    disputeFacts: z.array(DisputeFactSchema).max(64),
    unresolvedEvidence: z.array(UnresolvedEvidenceItemSchema).max(256),
  })
  .strict()
  .superRefine((input, ctx) => {
    for (const [i, m] of input.measurements.entries()) {
      if (m.subjectId !== input.subject.subjectId) {
        ctx.addIssue({
          code: "custom",
          path: ["measurements", i, "subjectId"],
          message: "measurement subjectId must match gate subject",
        });
      }
    }
    const measurementIds = new Set(input.measurements.map((m) => m.measurementId));
    if (measurementIds.size !== input.measurements.length) {
      ctx.addIssue({ code: "custom", path: ["measurements"], message: "measurementId values must be unique" });
    }
    for (const [i, f] of input.verificationFacts.entries()) {
      if (!measurementIds.has(f.measurementId)) {
        ctx.addIssue({
          code: "custom",
          path: ["verificationFacts", i, "measurementId"],
          message: "verification fact references unknown measurement",
        });
      }
    }
    for (const [i, d] of input.disputeFacts.entries()) {
      if (d.subjectId !== input.subject.subjectId) {
        ctx.addIssue({
          code: "custom",
          path: ["disputeFacts", i, "subjectId"],
          message: "dispute subjectId must match gate subject",
        });
      }
    }
    const unresolvedIds = new Set<string>();
    const unresolvedPairs = new Set<string>();
    for (const [i, u] of input.unresolvedEvidence.entries()) {
      if (unresolvedIds.has(u.unresolvedId)) {
        ctx.addIssue({
          code: "custom",
          path: ["unresolvedEvidence", i, "unresolvedId"],
          message: "unresolvedId values must be unique",
        });
      }
      unresolvedIds.add(u.unresolvedId);
      if (u.ingestRowId !== undefined) {
        const pair = JSON.stringify([u.ingestRowId, u.reason]);
        if (unresolvedPairs.has(pair)) {
          ctx.addIssue({
            code: "custom",
            path: ["unresolvedEvidence", i],
            message: "duplicate (ingestRowId, reason) pair",
          });
        }
        unresolvedPairs.add(pair);
      }
    }
    // Exactly-once rule: a source represented as a measurement must not also
    // produce unresolved evidence. Join keys available at core level are the
    // artifact content digest and artifact reference.
    const measurementDigests = new Set(
      input.measurements.map((m) => m.artifact?.contentDigest).filter((d): d is string => d !== undefined),
    );
    const measurementRefs = new Set(input.measurements.map((m) => m.artifact?.artifactRef).filter((r): r is string => r !== undefined));
    for (const [i, u] of input.unresolvedEvidence.entries()) {
      if (u.contentDigest !== undefined && measurementDigests.has(u.contentDigest)) {
        ctx.addIssue({
          code: "custom",
          path: ["unresolvedEvidence", i, "contentDigest"],
          message: "exactly-once violation: contentDigest already represented as measurement",
        });
      }
      if (u.artifactRef !== undefined && measurementRefs.has(u.artifactRef)) {
        ctx.addIssue({
          code: "custom",
          path: ["unresolvedEvidence", i, "artifactRef"],
          message: "exactly-once violation: artifactRef already represented as measurement",
        });
      }
    }
  });

export type GateInput = z.infer<typeof GateInputSchema>;
export type PolicyConstraint = z.infer<typeof ConstraintSchema>;
export type Measurement = z.infer<typeof MeasurementSchema>;
export type VerificationFact = z.infer<typeof VerificationFactSchema>;
export type DisputeFact = z.infer<typeof DisputeFactSchema>;
export type VerificationKind = (typeof VERIFICATION_KINDS)[number];
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

function measurementDedupKey(m: Measurement): string {
  // C1 fix: the tuple covers the full measurement semantics — value, unit,
  // method and dimension included. Only truly identical observations carried
  // under different ids collapse; conflicting readings of the "same" artifact
  // survive and are adjudicated by the conservative violation-wins logic,
  // never silently erased. JSON encoding makes the key injective (no
  // separator-injection through unicode control chars).
  // Artifact digest and ref occupy INDEPENDENT tuple positions — never a
  // merged fallback key. A ref-only measurement can never collide with a
  // digest-bearing one, so digest-carrying evidence cannot be erased by a
  // type-confused decoy (C1 re-review bypass).
  return JSON.stringify([
    m.artifact?.contentDigest ?? null,
    m.artifact?.artifactRef ?? null,
    m.subjectId,
    m.dimension,
    m.property,
    m.value,
    m.unit,
    m.method,
    m.measuredAt,
    m.source.sourceId,
  ]);
}

function canonicalMeasurementOrderKey(m: Measurement): string {
  return `${measurementDedupKey(m)}\u0000${m.measurementId}`;
}

/** μB/μC: dedup is normalization, not evaluation. Duplicates (same identity
 *  tuple) are semantically null — they must not affect the action AND must
 *  not affect the commitment. Dedupe in canonical order so the result does
 *  not depend on input array ordering; drop verification facts of dropped
 *  duplicates along with them. */
export function normalizeGateInput(input: GateInput): { normalized: GateInput; duplicatesDropped: number } {
  const sorted = [...input.measurements].sort((a, b) => {
    const ka = canonicalMeasurementOrderKey(a);
    const kb = canonicalMeasurementOrderKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const seen = new Set<string>();
  const kept: Measurement[] = [];
  let duplicatesDropped = 0;
  for (const m of sorted) {
    const key = measurementDedupKey(m);
    if (seen.has(key)) {
      duplicatesDropped += 1;
      continue;
    }
    seen.add(key);
    kept.push(m);
  }
  const keptIds = new Set(kept.map((m) => m.measurementId));
  const verificationFacts = input.verificationFacts.filter((f) => keptIds.has(f.measurementId));
  const unresolvedEvidence = [...input.unresolvedEvidence].sort((a, b) =>
    a.unresolvedId < b.unresolvedId ? -1 : a.unresolvedId > b.unresolvedId ? 1 : 0,
  );
  return { normalized: { ...input, measurements: kept, verificationFacts, unresolvedEvidence }, duplicatesDropped };
}

export function parseGateInput(input: unknown): GateInput {
  return parseGateInputWithStats(input).normalized;
}

export function parseGateInputWithStats(input: unknown): { normalized: GateInput; duplicatesDropped: number } {
  const parsed = GateInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new GateInputValidationError(
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`),
    );
  }
  validatePolicy(parsed.data);
  return normalizeGateInput(parsed.data);
}

/** Decision 4: a gated policy that resolves to zero applicable constraints is
 *  a policy validation error, never RELEASE/HOLD. Same for empty dimensions. */
export function validatePolicy(input: GateInput): void {
  if (input.policy.constraints.length === 0) {
    throw new GatePolicyValidationError("gated policy has zero applicable constraints");
  }
  if (input.policy.requiredDimensions.length === 0) {
    throw new GatePolicyValidationError("gated policy declares zero required dimensions");
  }
  const dimensionSet = new Set(input.policy.constraints.map((c) => c.dimension));
  const uncovered = input.policy.requiredDimensions.filter((d) => !dimensionSet.has(d));
  if (uncovered.length > 0) {
    throw new GatePolicyValidationError(
      `required dimensions without any constraint: ${uncovered.join(", ")}`,
    );
  }
  const requiredSet = new Set(input.policy.requiredDimensions);
  const dead = input.policy.constraints.filter((c) => !requiredSet.has(c.dimension));
  if (dead.length > 0) {
    throw new GatePolicyValidationError(
      `constraints target dimensions outside requiredDimensions and would be silently unevaluated: ${dead.map((c) => c.constraintId).join(", ")}`,
    );
  }
}
