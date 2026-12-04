/** SLICE-241-3: software release-gate evaluation + candidate construction. */
import { createHash } from "node:crypto";
import { canonicalJson } from "../../eaas/verdict";
import {
  TransitionCandidateSchema,
  type CandidateEvidenceRef,
  type TransitionCandidate,
} from "../commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
  type DigestDescriptor,
} from "../commitment/digests";
import { normalizeHex64 } from "../measurement/canonical";
import type { ProcessEventProjection } from "../projections/types";
import {
  buildAssetRef,
  commitAssetRef,
  releaseAssetRef,
  softwareInputDigest,
  specAssetRef,
} from "./helpers";
import type {
  SoftwareCiReportInput,
  SoftwareCommitInput,
  SoftwareReleaseInput,
  SoftwareReviewInput,
} from "./types";
import type { SoftwareConformanceFixture } from "./conformance-types";

export const SOFTWARE_RELEASE_POLICY_REF = "software.release-gate/1" as const;

export interface ReleaseEvaluationMaterials {
  commitInput: SoftwareCommitInput;
  ciInput: SoftwareCiReportInput;
  reviewInput: SoftwareReviewInput;
  releaseInput: SoftwareReleaseInput;
  commitProjection: ProcessEventProjection;
  ciProjection: ProcessEventProjection;
  reviewProjection: ProcessEventProjection;
  releaseProjection: ProcessEventProjection;
  ciDocument: unknown;
  releaseDocument: unknown;
  ciContent: Uint8Array;
  releaseContent: Uint8Array;
}

export type SoftwareVerificationRejectionCode =
  | "ACTOR_UNRESOLVED"
  | "ASSET_UNRESOLVED"
  | "EVIDENCE_MISMATCH"
  | "POLICY_HASH_MISMATCH"
  | "TRANSITION_NOT_ALLOWED"
  | "NO_ACCEPTING_VERDICT";

export interface SoftwareVerificationRejection {
  code: SoftwareVerificationRejectionCode;
  message: string;
  field?: string;
}

export interface SoftwareReleaseGateEvaluation {
  accepted: boolean;
  reasons: string[];
  rejections: SoftwareVerificationRejection[];
  candidate?: TransitionCandidate;
  policyHash: DigestDescriptor;
  evidenceRefs: CandidateEvidenceRef[];
}

interface DocumentLike {
  contentDigest?: { value?: string };
  uri?: string;
}

const asDocument = (value: unknown): DocumentLike =>
  typeof value === "object" && value !== null ? (value as DocumentLike) : {};

const sha256Bytes = (bytes: Uint8Array) =>
  `0x${createHash("sha256").update(bytes).digest("hex")}`;

const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const hex = (value: string | undefined) =>
  value === undefined ? undefined : normalizeHex64(value);

function lineageMatches(
  fixture: SoftwareConformanceFixture,
  m: ReleaseEvaluationMaterials,
): boolean {
  const expected = [
    {
      parent: specAssetRef(m.commitInput.spec),
      child: commitAssetRef(m.commitInput.sha),
    },
    {
      parent: commitAssetRef(m.commitInput.sha),
      child: buildAssetRef(m.ciInput.buildId),
    },
    {
      parent: buildAssetRef(m.ciInput.buildId),
      child: releaseAssetRef(
        m.releaseInput.tag,
        m.releaseInput.digest,
        m.releaseInput.digestAlgorithm,
      ),
    },
  ];
  return expected.every((want) =>
    fixture.lineage.some((raw) => {
      const r = raw as {
        parentAssetRef?: unknown;
        childAssetRef?: unknown;
        relationType?: string;
      };
      return (
        r.relationType === "DERIVED_FROM" &&
        sameJson(r.parentAssetRef, want.parent) &&
        sameJson(r.childAssetRef, want.child)
      );
    }),
  );
}

export function reviewAttestationDigest(input: SoftwareReviewInput): string {
  return softwareInputDigest({
    reviewId: input.reviewId,
    reviewer: input.reviewer,
    verdict: input.verdict,
    diffDigest: input.diffDigest,
    diffDigestAlgorithm: input.diffDigestAlgorithm,
    ...(input.signature ? { signature: input.signature } : {}),
  });
}

/**
 * Domain verification for the software gate. This deliberately mirrors the
 * 237 accept/reject boundary without routing software inputs through the
 * econ-events verifier: policy satisfaction, subject continuity, strict
 * evidence bytes, lineage, and candidate schema are checked here; only the
 * ACCEPTED result may enter createCommitment.
 */
export function evaluateSoftwareReleaseGate(
  fixture: SoftwareConformanceFixture,
  m: ReleaseEvaluationMaterials,
): SoftwareReleaseGateEvaluation {
  const reasons: string[] = [];
  const rejections: SoftwareVerificationRejection[] = [];
  const push = (code: SoftwareVerificationRejectionCode, message: string, field?: string) => {
    reasons.push(message);
    rejections.push({ code, message, ...(field ? { field } : {}) });
  };
  const unsupportedCode = (projection: ProcessEventProjection, fallback: SoftwareVerificationRejectionCode) =>
    projection.mapping.issues.some((issue) => issue.code === "ACTOR_UNRESOLVED")
      ? "ACTOR_UNRESOLVED"
      : fallback;
  const unsupportedMessage = (projection: ProcessEventProjection, label: string) => {
    const actorIssue = projection.mapping.issues.find((issue) => issue.code === "ACTOR_UNRESOLVED");
    return actorIssue
      ? `${label} projection is not SUPPORTED: actor unresolved at ${actorIssue.field ?? "unknown field"} (${actorIssue.message})`
      : `${label} projection is not SUPPORTED`;
  };
  const policyHash = portableDigest(DIGEST_DOMAIN_SEPARATORS.POLICY, fixture.policy);
  const ciDocument = asDocument(m.ciDocument);
  const releaseDocument = asDocument(m.releaseDocument);
  const ciContentHash = sha256Bytes(m.ciContent);
  const releaseContentHash = sha256Bytes(m.releaseContent);
  const ciDocHash = hex(ciDocument.contentDigest?.value);
  const releaseDocHash = hex(releaseDocument.contentDigest?.value);
  const reviewDigest = reviewAttestationDigest(m.reviewInput);

  if (fixture.policyRef.hash.toLowerCase() !== policyHash.value) {
    push("POLICY_HASH_MISMATCH", "policyRef hash does not match recomputed policy digest", "policyRef");
  }
  if (m.commitProjection.mapping.status !== "SUPPORTED") {
    push(unsupportedCode(m.commitProjection, "NO_ACCEPTING_VERDICT"), unsupportedMessage(m.commitProjection, "commit"), "commitProjection");
  }
  if (m.ciProjection.mapping.status !== fixture.policy.required.ci.projectionStatus) {
    push(unsupportedCode(m.ciProjection, "NO_ACCEPTING_VERDICT"), "ci projection status does not satisfy release policy", "ciProjection");
  }
  if (m.ciInput.status !== fixture.policy.required.ci.status) {
    push("NO_ACCEPTING_VERDICT", `ci status "${m.ciInput.status}" does not satisfy release policy`, "ciInput.status");
  }
  if (m.reviewProjection.mapping.status !== fixture.policy.required.review.projectionStatus) {
    push(unsupportedCode(m.reviewProjection, "TRANSITION_NOT_ALLOWED"), "review projection status does not satisfy release policy", "reviewProjection");
  }
  if (m.reviewInput.verdict !== fixture.policy.required.review.verdict) {
    push("TRANSITION_NOT_ALLOWED", `review verdict "${m.reviewInput.verdict}" does not satisfy release policy`, "reviewInput.verdict");
  }
  if (m.releaseProjection.mapping.status !== "SUPPORTED") {
    push(unsupportedCode(m.releaseProjection, "NO_ACCEPTING_VERDICT"), unsupportedMessage(m.releaseProjection, "release"), "releaseProjection");
  }

  if (
    m.ciInput.commitSha !== m.commitInput.sha ||
    m.reviewInput.commitSha !== m.commitInput.sha ||
    m.releaseInput.commitSha !== m.commitInput.sha
  ) {
    push("NO_ACCEPTING_VERDICT", "commit identity is not continuous across ci/review/release inputs", "commitSha");
  }
  if (
    m.reviewInput.buildId !== m.ciInput.buildId ||
    m.releaseInput.buildId !== m.ciInput.buildId
  ) {
    push("NO_ACCEPTING_VERDICT", "build identity is not continuous across ci/review/release inputs", "buildId");
  }
  if (hex(m.ciInput.reportDigest) !== ciContentHash || ciDocHash !== ciContentHash) {
    push("EVIDENCE_MISMATCH", "ci evidence digest does not match exact committed content bytes", "ciEvidence");
  }
  if (hex(m.releaseInput.digest) !== releaseContentHash || releaseDocHash !== releaseContentHash) {
    push("EVIDENCE_MISMATCH", "release evidence digest does not match exact committed content bytes", "releaseEvidence");
  }
  if (!lineageMatches(fixture, m)) {
    push("ASSET_UNRESOLVED", "spec → commit → build → release lineage is incomplete", "lineage");
  }

  const evidenceRefs: CandidateEvidenceRef[] = [
    {
      type: "document",
      hash: ciDocHash ?? ciContentHash,
      ...(ciDocument.uri ? { uri: ciDocument.uri } : {}),
    },
    { type: "signature", hash: reviewDigest },
    {
      type: "document",
      hash: releaseDocHash ?? releaseContentHash,
      ...(releaseDocument.uri ? { uri: releaseDocument.uri } : {}),
    },
  ];

  if (reasons.length > 0) {
    return { accepted: false, reasons, rejections, policyHash, evidenceRefs };
  }

  const releaseAsset = releaseAssetRef(
    m.releaseInput.tag,
    m.releaseInput.digest,
    m.releaseInput.digestAlgorithm,
  );
  const candidateParse = TransitionCandidateSchema.safeParse({
    subjectAssetRef: releaseAsset,
    fromState: fixture.policy.transition.fromState,
    toState: fixture.policy.transition.toState,
    causationEventRefs: [
      { spec: m.ciProjection.sourceEvent.spec, id: m.ciProjection.sourceEvent.id },
      { spec: m.reviewProjection.sourceEvent.spec, id: m.reviewProjection.sourceEvent.id },
      { spec: m.releaseProjection.sourceEvent.spec, id: m.releaseProjection.sourceEvent.id },
    ],
    evidenceRefs,
    policyRef: SOFTWARE_RELEASE_POLICY_REF,
    proposedByAdapter: { name: "software", version: "0.1.0" },
  });
  if (!candidateParse.success) {
    return {
      accepted: false,
      reasons: [
        `candidate invalid: ${candidateParse.error.issues[0]?.message ?? "schema rejection"}`,
      ],
      rejections: [
        {
          code: "NO_ACCEPTING_VERDICT",
          message: `candidate invalid: ${candidateParse.error.issues[0]?.message ?? "schema rejection"}`,
          field: "candidate",
        },
      ],
      policyHash,
      evidenceRefs,
    };
  }
  return {
    accepted: true,
    reasons: [],
    rejections: [],
    candidate: candidateParse.data,
    policyHash,
    evidenceRefs,
  };
}
