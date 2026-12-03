/** SLICE-241-4: deterministic negative-case evaluation for software conformance. */
import { projectCommit } from "./adapter";
import { materials, projectFixture } from "./conformance-fixture-run";
import {
  evaluateSoftwareReleaseGate,
  type SoftwareVerificationRejectionCode,
} from "./conformance-verify";
import type {
  SoftwareConformanceDeps,
  SoftwareConformanceFixture,
} from "./conformance-types";

export type SoftwareNegativeCaseId =
  | "ci-fail"
  | "review-reject"
  | "release-evidence-mismatch"
  | "unknown-committer";

export interface SoftwareNegativeCaseResult {
  id: SoftwareNegativeCaseId;
  accepted: false;
  codes: SoftwareVerificationRejectionCode[];
  reasons: string[];
  candidateCreated: false;
  dependencyBlocked?: string[];
  projectionStatus?: string;
  projectionIssueCodes?: string[];
}

const result = (
  id: SoftwareNegativeCaseId,
  evaluation: ReturnType<typeof evaluateSoftwareReleaseGate>,
  extra: Partial<SoftwareNegativeCaseResult> = {},
): SoftwareNegativeCaseResult => ({
  id,
  accepted: false,
  codes: evaluation.rejections.map((r) => r.code),
  reasons: evaluation.rejections.map((r) => r.message),
  candidateCreated: false,
  ...extra,
});

export async function evaluateSoftwareNegativeCases(
  fixture: SoftwareConformanceFixture,
  deps: SoftwareConformanceDeps,
  workflowRef?: { workflowId: string; version: string },
): Promise<SoftwareNegativeCaseResult[]> {
  const projections = await projectFixture(fixture, deps, workflowRef);
  const out: SoftwareNegativeCaseResult[] = [];

  const ciFailSameBuild = { ...fixture.inputs.ciPass, status: "fail" as const };
  const ciFail = evaluateSoftwareReleaseGate(
    fixture,
    materials(
      fixture,
      projections,
      ciFailSameBuild,
      projections.ciPass,
      fixture.inputs.reviewApprove,
      projections.reviewApprove,
    ),
  );
  const workflow = fixture.workflow as { steps?: { stepId: string; dependsOn: string[] }[] };
  const completedSteps = new Set(["commit"]);
  const dependencyBlocked = (workflow.steps ?? [])
    .filter((step) => !step.dependsOn.every((dep) => completedSteps.has(dep)))
    .map((step) => step.stepId);
  out.push(result("ci-fail", ciFail, { dependencyBlocked }));

  const reviewReject = evaluateSoftwareReleaseGate(
    fixture,
    materials(
      fixture,
      projections,
      fixture.inputs.ciPass,
      projections.ciPass,
      fixture.inputs.reviewReject,
      projections.reviewReject,
    ),
  );
  out.push(result("review-reject", reviewReject));

  const forgedRelease = Uint8Array.from(fixture.artifactContents.release);
  forgedRelease[forgedRelease.length - 2] = 0x20;
  const forgedFixture: SoftwareConformanceFixture = {
    ...fixture,
    artifactContents: { ...fixture.artifactContents, release: forgedRelease },
  };
  const evidenceMismatch = evaluateSoftwareReleaseGate(
    forgedFixture,
    materials(
      forgedFixture,
      projections,
      forgedFixture.inputs.ciPass,
      projections.ciPass,
      forgedFixture.inputs.reviewApprove,
      projections.reviewApprove,
    ),
  );
  out.push(result("release-evidence-mismatch", evidenceMismatch));

  const unknownCommit = await projectCommit(
    { ...fixture.inputs.commit, author: "fixture:software:unknown-committer" },
    { resolver: deps.resolver, ...(workflowRef ? { workflowRef } : {}) },
  );
  const unknownCommitter = evaluateSoftwareReleaseGate(
    fixture,
    materials(
      fixture,
      { ...projections, commit: unknownCommit },
      fixture.inputs.ciPass,
      projections.ciPass,
      fixture.inputs.reviewApprove,
      projections.reviewApprove,
    ),
  );
  out.push(result("unknown-committer", unknownCommitter, {
    projectionStatus: unknownCommit.mapping.status,
    projectionIssueCodes: unknownCommit.mapping.issues.map((issue) => issue.code),
  }));

  return out;
}
