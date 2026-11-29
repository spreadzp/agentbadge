/**
 * SLICE-237-1: TransitionCandidate — the adapter's PROPOSAL of a state
 * transition, built from a verify ProcessEventProjection (D-235-28:
 * Domain Events → Adapter (candidate) → Central Verification Service).
 *
 * A candidate is not a fact: until 237-2 verification ACCEPTs it, it is
 * only an interpretation lifted from `interpretation.domainData.
 * commitmentPotential` (236-5 emits it when outcome=pass ∧ policyRef).
 * REJECTED candidates never become commitments — they live in logs with
 * structured reasons (Landmine: log rejections, don't swallow them).
 * Zod-first contract-MIRROR schemas — the server does NOT link
 * @agentbadge/process-contracts (D-235-12); bounds/regexes mirror
 * packages/process-contracts/src/v1 in lockstep.
 */
import { z } from "zod";
import type { ProcessEventProjection } from "../projections/types";

const NAMESPACE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const REFERENCE_TYPE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ASSET_TYPE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** domain.state labels — "supply-chain.paid"; same dotted-label shape. */
const STATE_RE = ASSET_TYPE_RE;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/;
const HEX64_RE = /^0x[0-9a-fA-F]{64}$/;
const DIGEST_VALUE_RE = /^(0x)?[0-9a-fA-F]+$/;

/** SpecEventRefSchema mirror — {spec, id} pointer to a foreign event. */
export const SpecEventRefSchema = z
  .object({
    spec: z.string().min(1).max(128),
    id: z.string().min(1).max(512),
  })
  .strict();
export type SpecEventRef = z.infer<typeof SpecEventRefSchema>;

export const ExternalReferenceSchema = z
  .object({
    namespace: z.string().min(3).max(255).regex(NAMESPACE_RE),
    referenceType: z.string().min(1).max(64).regex(REFERENCE_TYPE_RE),
    value: z.string().min(1).max(512),
  })
  .strict();

/** AssetRefSchema mirror — the projection's own subjectRef shape. */
export const CandidateAssetRefSchema = z
  .object({
    assetType: z.string().min(3).max(128).regex(ASSET_TYPE_RE),
    domain: z.string().min(1).max(64).regex(DOMAIN_RE),
    externalReferences: z.array(ExternalReferenceSchema).min(1).max(64),
    contentDigest: z
      .object({
        algorithm: z.string().min(1).max(32),
        value: z.string().min(1).max(256).regex(DIGEST_VALUE_RE),
      })
      .strict()
      .optional(),
  })
  .strict();

/** EvidenceIssuerCompat mirror — issuer address is left OPEN on read
 *  (candidate ≠ contract; 237-2 validates issuer semantics). */
export const CandidateEvidenceIssuerSchema = z
  .object({
    address: z.string().min(1).max(256),
    type: z.string().min(1).max(32),
    label: z.string().max(256).optional(),
  })
  .strict();

/** Evidence pointer (a LINK, not a fact — D-235-15). issuer optional:
 *  verdict-level evidence may carry only a digest. */
export const CandidateEvidenceRefSchema = z
  .object({
    type: z.string().min(1).max(32),
    hash: z.string().regex(HEX64_RE),
    issuer: CandidateEvidenceIssuerSchema.optional(),
    uri: z.string().max(2048).optional(),
  })
  .strict();
export type CandidateEvidenceRef = z.infer<typeof CandidateEvidenceRefSchema>;

const stateLabel = () => z.string().min(3).max(128).regex(STATE_RE);

/** What the adapter proposes (pre-verification). Custody ordering
 *  (D-235-28): built AFTER hop ACCEPTED, BEFORE escrow settle — settle
 *  rides relatedSettlementRefs, NEVER causationEventRefs (unless a
 *  policy explicitly promotes it — no supply-chain policy does today). */
export const TransitionCandidateSchema = z
  .object({
    /** The asset whose state transitions — the verify projection's
     *  primary subject (subjectRefs[0]; custody subject is listed first). */
    subjectAssetRef: CandidateAssetRefSchema,
    /** Adapter custody labels — lifted verbatim from commitmentPotential. */
    fromState: stateLabel(),
    toState: stateLabel(),
    /** Events that CAUSED the transition: the hop's causal events in
     *  chronological order + the accepting verdict's own ref last. */
    causationEventRefs: z.array(SpecEventRefSchema).min(1).max(64),
    /** Escrow/pay refs — related to the transition, never its cause. */
    relatedSettlementRefs: z.array(SpecEventRefSchema).max(64).optional(),
    /** Evidence pointers assembled from the hop (handoff evidence,
     *  verdict digests…) — 237-2 checks existence + hash integrity. */
    evidenceRefs: z.array(CandidateEvidenceRefSchema).max(64),
    /** The verdict's policyRef verbatim — opaque at candidate level;
     *  237-2 loads it and checks the policyHash digest. */
    policyRef: z.string().min(1).max(512),
    /** WHO proposed: the projection's mapping {adapter, version}. */
    proposedByAdapter: z
      .object({
        name: z.string().min(1).max(64),
        version: z.string().min(5).max(64).regex(SEMVER_RE),
      })
      .strict(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.fromState === v.toState) {
      ctx.addIssue({
        code: "custom",
        path: ["toState"],
        message: "fromState and toState must differ",
      });
    }
  });
export type TransitionCandidate = z.infer<typeof TransitionCandidateSchema>;

/** What the caller knows about the causal hop — the pipeline hook
 *  assembles it from the materialized hop projections. */
export const CausationContextSchema = z
  .object({
    /** The hop's causal events, chronological (custody: the handoff
     *  ref). The accepting verify ref is appended by the builder. */
    hopEventRefs: z.array(SpecEventRefSchema).min(1).max(64),
    evidenceRefs: z.array(CandidateEvidenceRefSchema).max(64).optional(),
    relatedSettlementRefs: z.array(SpecEventRefSchema).max(64).optional(),
  })
  .strict();
export type CausationContext = z.infer<typeof CausationContextSchema>;

/** Structured reasons — rejected candidates are LOGGED with these
 *  (Landmine + backlog AC), never silently dropped. */
export const CANDIDATE_REJECTION = {
  /** domainData.outcome !== "pass" — no ACCEPTED verdict, no candidate. */
  VERDICT_NOT_ACCEPTED: "VERDICT_NOT_ACCEPTED",
  /** pass verdict but no commitmentPotential — the verdict carried no
   *  policyRef basis (or the adapter does not emit potential). */
  POLICY_REF_MISSING: "POLICY_REF_MISSING",
  /** commitmentPotential present but malformed (bad states, no policyRef…). */
  POTENTIAL_INVALID: "POTENTIAL_INVALID",
  /** subjectRefs empty — nothing to transition (PARTIAL+potential case:
   *  potential needs only outcome∧policyRef, not actor/asset resolution). */
  SUBJECT_MISSING: "SUBJECT_MISSING",
  /** causationContext failed to parse — ≥1 hopEventRef is required. */
  CAUSATION_INVALID: "CAUSATION_INVALID",
  /** Built candidate failed its own schema — a builder/mirror bug. */
  CANDIDATE_INVALID: "CANDIDATE_INVALID",
} as const;
export type CandidateRejectionCode =
  (typeof CANDIDATE_REJECTION)[keyof typeof CANDIDATE_REJECTION];

export interface CandidateRejection {
  code: CandidateRejectionCode;
  message: string;
  field?: string;
}

export type BuildCandidateResult =
  | { ok: true; candidate: TransitionCandidate }
  | { ok: false; rejection: CandidateRejection };

export interface BuildCandidateDeps {
  /** Rejection sink — the pipeline wires real logging here. */
  onReject?: (rejection: CandidateRejection) => void;
}

/** commitmentPotential verbatim shape (236-5 helpers.ts) — non-strict
 *  on purpose: a MINOR adapter bump may add optional fields, and a
 *  candidate builder must not choke on data it does not consume. */
const CommitmentPotentialSchema = z.object({
  fromState: stateLabel(),
  toState: stateLabel(),
  policyRef: z.string().min(1).max(512),
  criteriaDigest: z.string().optional(),
  evidenceHash: z.string().optional(),
  verifierVersion: z.string().optional(),
});

const reject = (
  deps: BuildCandidateDeps | undefined,
  rejection: CandidateRejection,
): BuildCandidateResult => {
  deps?.onReject?.(rejection);
  return { ok: false, rejection };
};

/**
 * buildCandidate(verifyProjection, causationContext): projection →
 * candidate proposal. Pure — reads, decides, returns; every rejection is
 * reported through deps.onReject AND the result (structured reason).
 *
 * The builder does NOT gate on mapping.status: potential is also emitted
 * on PARTIAL (it depends only on outcome∧policyRef — D-237-Q2 landmine).
 * Whether PARTIAL may trigger the pipeline is the trigger's decision;
 * semantic admissibility (ACTOR_UNRESOLVED → REJECTED) is 237-2's call.
 */
export function buildCandidate(
  projection: ProcessEventProjection,
  context: unknown,
  deps?: BuildCandidateDeps,
): BuildCandidateResult {
  const dd = projection.interpretation.domainData ?? {};

  if (dd.outcome !== "pass") {
    return reject(deps, {
      code: CANDIDATE_REJECTION.VERDICT_NOT_ACCEPTED,
      field: "interpretation.domainData.outcome",
      message: `verdict outcome is "${String(dd.outcome)}", need "pass"`,
    });
  }

  if (dd.commitmentPotential === undefined) {
    return reject(deps, {
      code: CANDIDATE_REJECTION.POLICY_REF_MISSING,
      field: "interpretation.domainData.policyRef",
      message:
        "pass verdict carries no commitmentPotential — verdict had no policyRef basis",
    });
  }

  const pot = CommitmentPotentialSchema.safeParse(dd.commitmentPotential);
  if (!pot.success) {
    return reject(deps, {
      code: CANDIDATE_REJECTION.POTENTIAL_INVALID,
      field: "interpretation.domainData.commitmentPotential",
      message: `malformed commitmentPotential: ${pot.error.issues[0]?.message ?? "parse failed"}`,
    });
  }
  const potential = pot.data;

  const subject = projection.interpretation.subjectRefs[0];
  if (!subject) {
    return reject(deps, {
      code: CANDIDATE_REJECTION.SUBJECT_MISSING,
      field: "interpretation.subjectRefs",
      message: "projection has potential but no subject asset ref",
    });
  }

  const ctx = CausationContextSchema.safeParse(context);
  if (!ctx.success) {
    return reject(deps, {
      code: CANDIDATE_REJECTION.CAUSATION_INVALID,
      field: "causationContext",
      message: `causation context invalid: ${ctx.error.issues[0]?.message ?? "parse failed"}`,
    });
  }

  // causation = the hop's causal events + the accepting verdict itself;
  // dedup keeps first occurrence (verdict may ride hop refs). 237-10
  // M-8: JSON-pair key — `${spec}#${id}` collides on # in either field.
  const verdictRef: SpecEventRef = {
    spec: projection.sourceEvent.spec,
    id: projection.sourceEvent.id,
  };
  const seen = new Set<string>();
  const causationEventRefs = [...ctx.data.hopEventRefs, verdictRef].filter(
    (r) => {
      const k = JSON.stringify([r.spec, r.id]);
      return seen.has(k) ? false : (seen.add(k), true);
    },
  );

  const built = TransitionCandidateSchema.safeParse({
    subjectAssetRef: subject,
    fromState: potential.fromState,
    toState: potential.toState,
    causationEventRefs,
    ...(ctx.data.relatedSettlementRefs !== undefined
      ? { relatedSettlementRefs: ctx.data.relatedSettlementRefs }
      : {}),
    evidenceRefs: ctx.data.evidenceRefs ?? [],
    policyRef: potential.policyRef,
    proposedByAdapter: {
      name: projection.mapping.adapter,
      version: projection.mapping.version,
    },
  });
  if (!built.success) {
    return reject(deps, {
      code: CANDIDATE_REJECTION.CANDIDATE_INVALID,
      message: `built candidate failed schema: ${built.error.issues[0]?.message ?? "parse failed"}`,
    });
  }
  return { ok: true, candidate: built.data };
}
