/**
 * SLICE-241-3 (D-241-Q7/Q8/Q9): deterministic software conformance runner.
 * Server runtime stays unlinked from @agentbadge/process-contracts: contract
 * validators and reference-vector verification are narrow injected ports.
 * The commitment path uses the EPIC-237 artifact + local anchor-outbox code;
 * the mock send never touches network or chain RPC.
 */
import { canonicalJson } from "../../eaas/verdict";
import { createCommitment } from "../commitment/create";
import { createMemoryCommitmentStore } from "../commitment/store";
import type { StateTransitionCommitment } from "../commitment/artifact";
import {
  evaluateSoftwareReleaseGate,
  SOFTWARE_RELEASE_POLICY_REF,
} from "./conformance-verify";
import {
  materials,
  projectFixture,
  strictDigestEvidence,
} from "./conformance-fixture-run";
import { anchorLocally } from "./conformance-local-anchor";
import type {
  ConformanceCriterion,
  SoftwareConformanceDeps,
  SoftwareConformanceFixture,
  SoftwareConformanceReport,
  SoftwareLocalAnchorEvidence,
} from "./conformance-types";

export type {
  SoftwareConformanceDeps,
  SoftwareConformanceFixture,
  SoftwareConformanceReport,
} from "./conformance-types";

const SYNTHETIC_MARKER =
  "fixture:software:* conformance data only — no production adoption claim";

const crit = (
  id: ConformanceCriterion["id"],
  ok: boolean,
  evidence: Record<string, unknown>,
): ConformanceCriterion => ({ id, status: ok ? "PASS" : "FAIL", evidence });

const issueMessages = (result: { success: boolean; error?: { issues?: { message: string }[] } }) =>
  result.success ? [] : (result.error?.issues ?? []).map((i) => i.message);

const forbiddenTerms = ["supply-chain", "supply_chain", "supplychain", "econ-events", "shipment", "custody", "physical.batch"];
const forbiddenHits = (value: unknown) => {
  const text = JSON.stringify(value)?.toLowerCase() ?? "";
  return forbiddenTerms.filter((term) => text.includes(term));
};

export async function runSoftwareConformance(
  fixture: SoftwareConformanceFixture,
  deps: SoftwareConformanceDeps,
): Promise<SoftwareConformanceReport> {
  const criteria: ConformanceCriterion[] = [];
  const c = deps.contracts;

  const workflowParsed = c.workflowDefinition.safeParse(fixture.workflow);
  const workflow = workflowParsed.success ? workflowParsed.data : undefined;
  const workflowIssues = workflow ? c.validateWorkflow(workflow) : [];
  criteria.push(crit("workflow-definition-valid", workflowParsed.success && workflowIssues.length === 0, {
    validator: "process-contracts/v1 WorkflowDefinitionSchema + validateWorkflow",
    workflowId: workflow?.workflowId,
    version: workflow?.version,
    domain: workflow?.domain,
    schemaIssues: issueMessages(workflowParsed),
    graphIssues: workflowIssues,
    issueCount: issueMessages(workflowParsed).length + workflowIssues.length,
  }));

  const stepResults = (workflow?.steps ?? []).map((step) => ({
    stepId: step.stepId,
    valid: c.processStep.safeParse(step).success,
  }));
  const releasePolicyRefs = workflow?.steps.find((s) => s.stepId === "release")?.policyRefs ?? [];
  const policyRefValid = c.policyRef.safeParse(fixture.policyRef).success;
  const releasePolicyRefsValid = releasePolicyRefs.length > 0 &&
    releasePolicyRefs.every((ref) => c.policyRef.safeParse(ref).success) &&
    releasePolicyRefs.some((ref) =>
      (ref as { hash?: string }).hash?.toLowerCase() === fixture.policyRef.hash.toLowerCase());
  criteria.push(crit("process-step-contract", stepResults.length === 4 && stepResults.every((s) => s.valid) && policyRefValid && releasePolicyRefsValid, {
    contract: "process-contracts/v1 ProcessStepSchema",
    stepCount: stepResults.length,
    stepTypes: (workflow?.steps ?? []).map((s) => s.stepType),
    invalidSteps: stepResults.filter((s) => !s.valid).map((s) => s.stepId),
    policyRefValid,
    releasePolicyRefsValid,
  }));

  const workflowRef = workflow
    ? { workflowId: workflow.workflowId, version: workflow.version }
    : undefined;
  const projections = await projectFixture(fixture, deps, workflowRef);
  const projectionList = [
    projections.commit,
    projections.ciPass,
    projections.reviewApprove,
    projections.release,
  ];

  const actorValues = Object.values(fixture.actors);
  const refValidation = {
    actorsValid: actorValues.every((a) => c.actorRef.safeParse(a).success),
    lineageValid: fixture.lineage.every((edge) => c.assetRelationship.safeParse(edge).success),
    lineageAssetsValid: fixture.lineage.every((edge) => {
      const e = edge as { parentAssetRef?: unknown; childAssetRef?: unknown };
      return c.assetRef.safeParse(e.parentAssetRef).success && c.assetRef.safeParse(e.childAssetRef).success;
    }),
    documentsValid: Object.values(fixture.documents).every((d) => c.documentArtifact.safeParse(d).success),
    projectionsValid: projectionList.every((p) => c.processEventProjection.safeParse(p).success),
  };
  const forbidden = forbiddenHits({
    manifest: fixture.manifest,
    actors: fixture.actors,
    workflow: fixture.workflow,
    policy: fixture.policy,
    policyRef: fixture.policyRef,
    inputs: fixture.inputs,
    lineage: fixture.lineage,
    documents: fixture.documents,
    projections: Object.values(projections),
  });
  criteria.push(crit("universal-refs-no-supply-chain", Object.values(refValidation).every(Boolean) && forbidden.length === 0, {
    ...refValidation,
    actorCount: actorValues.length,
    forbiddenTermsFound: forbidden,
    scanCoverage: "manifest+actors+workflow+policy+policyRef+all-inputs+lineage+documents+all-projections",
    actorTypes: actorValues.map((a) => (a as { type?: string }).type),
  }));

  const digestEvidence = strictDigestEvidence(fixture);
  const mappingChecks = {
    commit: projections.commit.interpretation.stepType === "software.commit" &&
      projections.commit.interpretation.domainData?.repo === fixture.inputs.commit.repo,
    ci: projections.ciPass.interpretation.stepType === "software.ci" &&
      projections.ciPass.interpretation.domainData?.status === fixture.inputs.ciPass.status,
    review: projections.reviewApprove.interpretation.stepType === "software.review" &&
      projections.reviewApprove.interpretation.domainData?.verdict === fixture.inputs.reviewApprove.verdict,
    release: projections.release.interpretation.stepType === "software.release" &&
      projections.release.interpretation.domainData?.tag === fixture.inputs.release.tag,
    sourceSpec: projectionList.every((p) => p.sourceEvent.spec === "software-input/1"),
    workflowRef: projectionList.every((p) =>
      p.interpretation.workflowRef?.workflowId === workflow?.workflowId &&
      p.interpretation.workflowRef?.version === workflow?.version),
  };
  criteria.push(crit("adapter-required-inputs", Object.values(mappingChecks).every(Boolean) && digestEvidence.ok, {
    mappingChecks,
    strictEvidenceBytes: digestEvidence.checks,
    requiredInputs: ["commit", "ci", "review", "release"],
    adapter: "src/server/lib/process/software/adapter.ts",
  }));

  const supported = Object.fromEntries(projectionList.map((p) => [
    p.interpretation.stepType ?? "unknown",
    p.mapping.status,
  ]));
  criteria.push(crit("required-events-supported", projectionList.every((p) => p.mapping.status === "SUPPORTED"), {
    statuses: supported,
    issueCounts: projectionList.map((p) => p.mapping.issues.length),
  }));

  const green = evaluateSoftwareReleaseGate(
    fixture,
    materials(fixture, projections, fixture.inputs.ciPass, projections.ciPass, fixture.inputs.reviewApprove, projections.reviewApprove),
  );
  const ciFailEval = evaluateSoftwareReleaseGate(
    fixture,
    materials(fixture, projections, fixture.inputs.ciFail, projections.ciFail, fixture.inputs.reviewApprove, projections.reviewApprove),
  );
  const reviewRejectEval = evaluateSoftwareReleaseGate(
    fixture,
    materials(fixture, projections, fixture.inputs.ciPass, projections.ciPass, fixture.inputs.reviewReject, projections.reviewReject),
  );
  criteria.push(crit("invalid-inputs-no-acceptance", !ciFailEval.accepted && !reviewRejectEval.accepted && !ciFailEval.candidate && !reviewRejectEval.candidate, {
    ciFail: {
      accepted: ciFailEval.accepted,
      candidateCreated: ciFailEval.candidate !== undefined,
      reasons: ciFailEval.reasons,
    },
    reviewReject: {
      accepted: reviewRejectEval.accepted,
      candidateCreated: reviewRejectEval.candidate !== undefined,
      reasons: reviewRejectEval.reasons,
    },
  }));

  let releaseCommitment: SoftwareConformanceReport["releaseCommitment"];
  let commitmentArtifact: StateTransitionCommitment | undefined;
  let localAnchor: SoftwareLocalAnchorEvidence | undefined;
  let reproducible = false;
  let commitmentError: string | undefined;
  if (green.accepted && green.candidate) {
    try {
      const accepted = { verdict: "ACCEPTED" as const, candidate: green.candidate, policyHash: green.policyHash };
      const first = await createCommitment(accepted, {
        signer: deps.signer,
        store: createMemoryCommitmentStore(),
      });
      const second = await createCommitment(accepted, {
        signer: deps.signer,
        store: createMemoryCommitmentStore(),
      });
      reproducible = first.ok && second.ok &&
        canonicalJson(first.artifact) === canonicalJson(second.artifact);
      if (first.ok) {
        commitmentArtifact = first.artifact;
        localAnchor = await anchorLocally(first.artifact, deps, fixture.inputs.release.at ?? "1970-01-01T00:00:00.000Z");
        releaseCommitment = {
          commitmentId: first.artifact.commitmentId.value,
          artifactHash: first.artifact.artifactHash.value,
          evidenceRoot: first.artifact.evidenceRoot.value,
          policyHash: first.artifact.policyHash.value,
          expectedPolicyHash: green.policyHash.value,
          fromState: first.artifact.fromState,
          toState: first.artifact.toState,
          verificationResult: first.artifact.verificationResult,
          transitionPolicyRef: SOFTWARE_RELEASE_POLICY_REF,
        };
        reproducible = reproducible &&
          c.stateTransitionCommitment.safeParse(first.artifact).success &&
          localAnchor.artifactHash === first.artifact.artifactHash.value &&
          localAnchor.commitmentId === first.artifact.commitmentId.value;
      }
    } catch (error) {
      commitmentError = error instanceof Error ? error.message : String(error);
    }
  }
  criteria.push(crit("release-commitment-reproducible", reproducible, {
    accepted: green.accepted,
    gateReasons: green.reasons,
    reproducible,
    commitmentError,
    commitmentId: releaseCommitment?.commitmentId,
    evidenceRoot: releaseCommitment?.evidenceRoot,
    artifactHash: releaseCommitment?.artifactHash,
    artifactSchemaValid: commitmentArtifact
      ? c.stateTransitionCommitment.safeParse(commitmentArtifact).success
      : false,
    verificationBoundary:
      "software release-gate domain verification; EPIC-237 createCommitment + local anchor-outbox downstream",
    anchorIntegrityGate: localAnchor ? "passed" : "not-run",
    anchor: localAnchor,
  }));

  let vectorEvidence: Record<string, unknown>;
  try {
    const vectors = deps.verifyReferenceVectors();
    vectorEvidence = {
      checked: vectors.checked,
      failureCount: vectors.failures.length,
      failures: vectors.failures,
      reference: "packages/process-contracts/vectors/v1 + scripts/verify-vectors.ts",
    };
    criteria.push(crit("reference-vectors-match", vectors.checked > 0 && vectors.failures.length === 0, vectorEvidence));
  } catch (error) {
    vectorEvidence = { checked: 0, failureCount: 1, failures: [error instanceof Error ? error.message : String(error)] };
    criteria.push(crit("reference-vectors-match", false, vectorEvidence));
  }

  const report: SoftwareConformanceReport = {
    schemaVersion: "software-conformance-report/1",
    synthetic: true,
    syntheticMarker: SYNTHETIC_MARKER,
    overall: criteria.every((x) => x.status === "PASS") ? "PASS" : "FAIL",
    criteria,
    ...(releaseCommitment ? { releaseCommitment } : {}),
    ...(commitmentArtifact ? { commitmentArtifact } : {}),
    ...(localAnchor ? { localAnchor } : {}),
  };
  return report;
}
