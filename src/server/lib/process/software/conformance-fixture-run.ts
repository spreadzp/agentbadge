/** SLICE-241-3: fixture projection/material assembly for the conformance runner. */
import { createHash } from "node:crypto";
import type { ProcessEventProjection } from "../projections/types";
import {
  projectCiReport,
  projectCommit,
  projectRelease,
  projectReview,
} from "./adapter";
import type { ReleaseEvaluationMaterials } from "./conformance-verify";
import type {
  SoftwareConformanceDeps,
  SoftwareConformanceFixture,
} from "./conformance-types";
import type {
  SoftwareCiReportInput,
  SoftwareReviewInput,
} from "./types";

export interface SoftwareFixtureProjections {
  commit: ProcessEventProjection;
  ciPass: ProcessEventProjection;
  ciFail: ProcessEventProjection;
  reviewApprove: ProcessEventProjection;
  reviewReject: ProcessEventProjection;
  release: ProcessEventProjection;
}

export const sha256Bytes = (bytes: Uint8Array) =>
  `0x${createHash("sha256").update(bytes).digest("hex")}`;
export const sha256Utf8 = (text: string) =>
  `0x${createHash("sha256").update(text, "utf8").digest("hex")}`;

const docDigest = (doc: unknown) =>
  typeof doc === "object" && doc !== null
    ? ((doc as { contentDigest?: { value?: string } }).contentDigest?.value ?? "").toLowerCase()
    : "";

export async function projectFixture(
  fixture: SoftwareConformanceFixture,
  deps: SoftwareConformanceDeps,
  workflowRef?: { workflowId: string; version: string },
): Promise<SoftwareFixtureProjections> {
  const options = { resolver: deps.resolver, ...(workflowRef ? { workflowRef } : {}) };
  const [commit, ciPass, ciFail, reviewApprove, reviewReject, release] = await Promise.all([
    projectCommit(fixture.inputs.commit, options),
    projectCiReport(fixture.inputs.ciPass, options),
    projectCiReport(fixture.inputs.ciFail, options),
    projectReview(fixture.inputs.reviewApprove, options),
    projectReview(fixture.inputs.reviewReject, options),
    projectRelease(fixture.inputs.release, options),
  ]);
  return { commit, ciPass, ciFail, reviewApprove, reviewReject, release };
}

export function materials(
  fixture: SoftwareConformanceFixture,
  projections: SoftwareFixtureProjections,
  ciInput: SoftwareCiReportInput,
  ciProjection: ProcessEventProjection,
  reviewInput: SoftwareReviewInput,
  reviewProjection: ProcessEventProjection,
): ReleaseEvaluationMaterials {
  const failedCi = ciInput.buildId === fixture.inputs.ciFail.buildId;
  return {
    commitInput: fixture.inputs.commit,
    ciInput,
    reviewInput,
    releaseInput: fixture.inputs.release,
    commitProjection: projections.commit,
    ciProjection,
    reviewProjection,
    releaseProjection: projections.release,
    ciDocument: failedCi ? fixture.documents.ciFail : fixture.documents.ci,
    releaseDocument: fixture.documents.release,
    ciContent: failedCi ? fixture.artifactContents.ciFail : fixture.artifactContents.ci,
    releaseContent: fixture.artifactContents.release,
  };
}

export function strictDigestEvidence(fixture: SoftwareConformanceFixture) {
  const checks = {
    ciPass:
      docDigest(fixture.documents.ci) === sha256Bytes(fixture.artifactContents.ci) &&
      fixture.inputs.ciPass.reportDigest.toLowerCase() === sha256Bytes(fixture.artifactContents.ci),
    ciFail:
      docDigest(fixture.documents.ciFail) === sha256Bytes(fixture.artifactContents.ciFail) &&
      fixture.inputs.ciFail.reportDigest.toLowerCase() === sha256Bytes(fixture.artifactContents.ciFail),
    release:
      docDigest(fixture.documents.release) === sha256Bytes(fixture.artifactContents.release) &&
      fixture.inputs.release.digest.toLowerCase() === sha256Bytes(fixture.artifactContents.release),
  };
  return { checks, ok: checks.ciPass && checks.ciFail && checks.release };
}
