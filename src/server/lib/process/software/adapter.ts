/**
 * SLICE-241-1 (D-241-Q1/Q2/Q4/Q5/Q6): software direct-input adapter.
 *
 * This module is deliberately NOT part of `process/adapters/`: that registry
 * routes econ-events/1 ledger events. Software conformance inputs never enter
 * the ledger and are projected only through these four named functions:
 * commit → CI → review → release. Review signatures are declared-attestation
 * evidence in Phase 0; no cryptographic verification is claimed here.
 */
import { createActorResolver } from "../resolver/actor-resolver";
import type { ActorResolver } from "../resolver/actor-resolver";
import type {
  ProcessEventProjection,
  WorkflowRef,
} from "../projections/types";
import {
  buildAssetRef,
  commitAssetRef,
  finalizeSoftwareProjection,
  releaseAssetRef,
  resolveSoftwareActors,
  softwareEvidenceRef,
  softwareInputDigest,
  specAssetRef,
} from "./helpers";
import type {
  SoftwareCiReportInput,
  SoftwareCommitInput,
  SoftwareReleaseInput,
  SoftwareReviewInput,
} from "./types";
import { normalizeHex64 } from "../measurement/canonical";

export type {
  SoftwareArtifactInput,
  SoftwareCiReportInput,
  SoftwareCommitInput,
  SoftwareReleaseInput,
  SoftwareReviewInput,
  SoftwareSpecInput,
} from "./types";

export interface SoftwareProjectionOptions {
  resolver?: ActorResolver;
  chainId?: number;
  /** Workflow-fixture position, 1-based. Defaults to the canonical step position. */
  seq?: number;
  workflowRef?: WorkflowRef;
}

let fallbackResolver: ActorResolver | undefined;
const defaultResolver = () => {
  fallbackResolver ??= createActorResolver();
  return fallbackResolver;
};

const resolverFor = (options: SoftwareProjectionOptions) =>
  options.resolver ?? defaultResolver();

export async function projectCommit(
  input: SoftwareCommitInput,
  options: SoftwareProjectionOptions = {},
): Promise<ProcessEventProjection> {
  const actors = await resolveSoftwareActors(
    resolverFor(options),
    [{ field: "author", raw: input.author }],
    options.chainId,
  );
  return finalizeSoftwareProjection({
    input,
    sourceId: input.sha,
    seq: options.seq ?? 1,
    stepType: "software.commit",
    subjectRefs: [specAssetRef(input.spec), commitAssetRef(input.sha)],
    actorRefs: actors.actorRefs,
    issues: actors.issues,
    workflowRef: options.workflowRef,
    domainData: {
      repo: input.repo,
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.message ? { message: input.message } : {}),
      files: [...input.files],
      ...(input.at ? { at: input.at } : {}),
      lineage: { spec: input.spec.id, commit: input.sha },
    },
  });
}

export async function projectCiReport(
  input: SoftwareCiReportInput,
  options: SoftwareProjectionOptions = {},
): Promise<ProcessEventProjection> {
  const actors = await resolveSoftwareActors(
    resolverFor(options),
    [{ field: "issuer", raw: input.issuer }],
    options.chainId,
  );
  const issuer = actors.byField.get("issuer");
  const evidenceHash = normalizeHex64(input.reportDigest);
  const evidence = issuer
    ? [softwareEvidenceRef("document", evidenceHash, issuer, input.reportUri)]
    : [];
  return finalizeSoftwareProjection({
    input,
    sourceId: input.buildId,
    seq: options.seq ?? 2,
    stepType: "software.ci",
    subjectRefs: [
      specAssetRef(input.spec),
      commitAssetRef(input.commitSha),
      buildAssetRef(input.buildId),
    ],
    actorRefs: actors.actorRefs,
    issues: actors.issues,
    workflowRef: options.workflowRef,
    domainData: {
      buildId: input.buildId,
      status: input.status,
      testsSummary: input.testsSummary,
      artifacts: input.artifacts,
      ...(input.at ? { at: input.at } : {}),
      lineage: {
        spec: input.spec.id,
        commit: input.commitSha,
        build: input.buildId,
      },
      evidence,
      evidenceDigest: {
        algorithm: input.reportDigestAlgorithm,
        value: evidenceHash,
      },
    },
  });
}

export async function projectReview(
  input: SoftwareReviewInput,
  options: SoftwareProjectionOptions = {},
): Promise<ProcessEventProjection> {
  const actors = await resolveSoftwareActors(
    resolverFor(options),
    [{ field: "reviewer", raw: input.reviewer }],
    options.chainId,
  );
  const reviewer = actors.byField.get("reviewer");
  const attestationDigest = softwareInputDigest({
    reviewId: input.reviewId,
    reviewer: input.reviewer,
    verdict: input.verdict,
    diffDigest: input.diffDigest,
    diffDigestAlgorithm: input.diffDigestAlgorithm,
    ...(input.signature ? { signature: input.signature } : {}),
  });
  const evidence = reviewer
    ? [softwareEvidenceRef("signature", attestationDigest, reviewer)]
    : [];
  return finalizeSoftwareProjection({
    input,
    sourceId: input.reviewId,
    seq: options.seq ?? 3,
    stepType: "software.review",
    subjectRefs: [specAssetRef(input.spec), commitAssetRef(input.commitSha)],
    actorRefs: actors.actorRefs,
    issues: actors.issues,
    workflowRef: options.workflowRef,
    domainData: {
      reviewId: input.reviewId,
      verdict: input.verdict,
      diffDigest: input.diffDigest,
      diffDigestAlgorithm: input.diffDigestAlgorithm,
      ...(input.signature ? { signature: input.signature } : {}),
      ...(input.at ? { at: input.at } : {}),
      lineage: {
        spec: input.spec.id,
        commit: input.commitSha,
        build: input.buildId,
      },
      evidence,
      evidenceDigest: { algorithm: "keccak256", value: attestationDigest },
      attestationVerification: "declared-only",
    },
  });
}

export async function projectRelease(
  input: SoftwareReleaseInput,
  options: SoftwareProjectionOptions = {},
): Promise<ProcessEventProjection> {
  const actors = await resolveSoftwareActors(
    resolverFor(options),
    [{ field: "issuer", raw: input.issuer }],
    options.chainId,
  );
  const issuer = actors.byField.get("issuer");
  const evidenceHash = normalizeHex64(input.digest);
  const evidence = issuer
    ? [softwareEvidenceRef("document", evidenceHash, issuer, input.manifestUri)]
    : [];
  return finalizeSoftwareProjection({
    input,
    sourceId: input.tag,
    seq: options.seq ?? 4,
    stepType: "software.release",
    subjectRefs: [
      specAssetRef(input.spec),
      commitAssetRef(input.commitSha),
      buildAssetRef(input.buildId),
      releaseAssetRef(input.tag, input.digest, input.digestAlgorithm),
    ],
    actorRefs: actors.actorRefs,
    issues: actors.issues,
    workflowRef: options.workflowRef,
    domainData: {
      tag: input.tag,
      artifacts: input.artifacts,
      ...(input.manifestUri ? { manifestUri: input.manifestUri } : {}),
      ...(input.at ? { at: input.at } : {}),
      lineage: {
        spec: input.spec.id,
        commit: input.commitSha,
        build: input.buildId,
        release: input.tag,
      },
      evidence,
      evidenceDigest: {
        algorithm: input.digestAlgorithm,
        value: evidenceHash,
      },
    },
  });
}
