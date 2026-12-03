/**
 * SLICE-241-1 evidence generator. Uses only synthetic fixture:software:* data;
 * no network, ledger, private keys, or production facts. Re-run from
 * hackathon/server: `bun docs/EPIC-241/evidence/generate-software-adapter-report.mts`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EvidenceRefSchema } from "../../../../../packages/process-contracts/src/v1/evidence-ref.ts";
import { ProcessEventProjectionSchema } from "../../../../../packages/process-contracts/src/v1/process-event-projection.ts";
import { validateWorkflow } from "../../../../../packages/process-contracts/src/v1/workflow-validation.ts";
import { WorkflowDefinitionSchema } from "../../../../../packages/process-contracts/src/v1/workflow-definition.ts";
import {
  projectCiReport,
  projectCommit,
  projectRelease,
  projectReview,
} from "../../../src/server/lib/process/software/adapter.ts";

const COMMIT_SHA = "a".repeat(40);
const DIFF_DIGEST = `0x${"d".repeat(64)}`;
const REPORT_DIGEST = `0x${"c".repeat(64)}`;
const RELEASE_DIGEST = `0x${"e".repeat(64)}`;
const spec = {
  id: "fixture-software-spec-v1",
  digest: `0x${"5".repeat(64)}`,
  digestAlgorithm: "sha256",
};

const commit = {
  spec,
  repo: "fixture-software/repo",
  sha: COMMIT_SHA,
  author: "fixture:software:committer",
  branch: "main",
  message: "fixture synthetic commit",
  files: ["src/index.ts", "tests/index.test.ts"],
  at: "2026-12-03T12:00:00.000Z",
};
const ci = {
  spec,
  commitSha: COMMIT_SHA,
  buildId: "fixture-build-42",
  status: "pass",
  testsSummary: { total: 12, passed: 12, failed: 0 },
  artifacts: [{
    name: "fixture-test-report.json",
    digest: REPORT_DIGEST,
    digestAlgorithm: "sha256",
    uri: "ipfs://fixture-software-ci-report",
  }],
  issuer: "fixture:software:ci-system",
  reportDigest: REPORT_DIGEST,
  reportDigestAlgorithm: "sha256",
  reportUri: "ipfs://fixture-software-ci-report",
  at: "2026-12-03T12:05:00.000Z",
};
const review = {
  spec,
  commitSha: COMMIT_SHA,
  buildId: "fixture-build-42",
  reviewId: "fixture-review-7",
  reviewer: "fixture:software:reviewer",
  verdict: "approve",
  diffDigest: DIFF_DIGEST,
  diffDigestAlgorithm: "sha256",
  signature: {
    scheme: "declared-fixture-attestation",
    value: `0x${"f".repeat(64)}`,
  },
  at: "2026-12-03T12:10:00.000Z",
};
const release = {
  spec,
  commitSha: COMMIT_SHA,
  buildId: "fixture-build-42",
  tag: "v0.1.0-fixture",
  digest: RELEASE_DIGEST,
  digestAlgorithm: "sha256",
  artifacts: [{
    name: "fixture-dist.tar.gz",
    digest: RELEASE_DIGEST,
    digestAlgorithm: "sha256",
    uri: "ipfs://fixture-software-release-manifest",
  }],
  issuer: "fixture:software:release-issuer",
  manifestUri: "ipfs://fixture-software-release-manifest",
  at: "2026-12-03T12:15:00.000Z",
};
const workflow = {
  schema: "workflow-definition/1",
  workflowId: "software-development-conformance",
  version: "0.1.0",
  domain: "software",
  steps: [
    { stepId: "commit", stepType: "software.commit", dependsOn: [], policyRefs: [] },
    { stepId: "ci", stepType: "software.ci", dependsOn: ["commit"], policyRefs: [] },
    { stepId: "review", stepType: "software.review", dependsOn: ["ci"], policyRefs: [] },
    { stepId: "release", stepType: "software.release", dependsOn: ["review"], policyRefs: [] },
  ],
};
const workflowRef = { workflowId: workflow.workflowId, version: workflow.version };

const [commitProjection, ciProjection, reviewProjection, releaseProjection] = await Promise.all([
  projectCommit(commit, { workflowRef }),
  projectCiReport(ci, { workflowRef }),
  projectReview(review, { workflowRef }),
  projectRelease(release, { workflowRef }),
]);
const rerun = await Promise.all([
  projectCommit(commit, { workflowRef }),
  projectCiReport(ci, { workflowRef }),
  projectReview(review, { workflowRef }),
  projectRelease(release, { workflowRef }),
]);
const projections = [commitProjection, ciProjection, reviewProjection, releaseProjection];
const workflowParsed = WorkflowDefinitionSchema.safeParse(workflow);
const unresolvedCommit = await projectCommit({
  ...commit,
  author: "fixture:software:unknown-committer",
}, { workflowRef });
const evidenceRefs = projections.flatMap((p) =>
  Array.isArray(p.interpretation.domainData?.evidence)
    ? p.interpretation.domainData.evidence
    : []);
const serialized = JSON.stringify(projections).toLowerCase();
const report = {
  schemaVersion: "epic-241-software-adapter-report/1",
  synthetic: true,
  syntheticMarker: "fixture:software:* conformance data only — no production adoption claim",
  adapter: {
    module: "src/server/lib/process/software/adapter.ts",
    directInput: true,
    ledgerAdapterRegistry: false,
    mappingVersion: "0.1.0",
  },
  inputs: { commit, ci, review, release },
  workflow,
  projections: {
    commit: commitProjection,
    ci: ciProjection,
    review: reviewProjection,
    release: releaseProjection,
  },
  negativeProbe: {
    input: "unknown fixture committer",
    status: unresolvedCommit.mapping.status,
    issues: unresolvedCommit.mapping.issues,
  },
  checks: {
    workflowSchemaValid: workflowParsed.success,
    workflowDagIssues: workflowParsed.success ? validateWorkflow(workflowParsed.data) : null,
    workflowStepTypesMatchProjections: projections.map((p) => p.interpretation.stepType)
      .every((stepType, i) => stepType === workflow.steps[i]?.stepType),
    lineageReferenceTypesByProjection: projections.map((p) =>
      p.interpretation.subjectRefs.map((a) => a.externalReferences[0]?.referenceType),
    ),
    projectionSchemaValid: projections.map((p) => ProcessEventProjectionSchema.safeParse(p).success),
    evidenceRefSchemaValid: evidenceRefs.map((e) => EvidenceRefSchema.safeParse(e).success),
    deterministicRerunBitwiseEqual: projections.every((p, i) => JSON.stringify(p) === JSON.stringify(rerun[i])),
    allRequiredMappingsSupported: projections.every((p) => p.mapping.status === "SUPPORTED"),
    unresolvedActorIsPartial: unresolvedCommit.mapping.status === "PARTIAL",
    noShipmentBatchCustodySemantics: !/(shipment|batch|custody|supply-chain)/.test(serialized),
    reviewAttestationDeclaredOnly: reviewProjection.interpretation.domainData?.attestationVerification === "declared-only",
    softwareModuleImportIsolation: [
      "src/server/lib/process/software/adapter.ts",
      "src/server/lib/process/software/helpers.ts",
      "src/server/lib/process/software/types.ts",
    ].every((file) => {
      const imports = (readFileSync(file, "utf8").match(/^import[\s\S]*?;$/gm) ?? []).join("\n");
      return !/(econ-events|process\/adapters|supply-chain)/.test(imports);
    }),
  },
};
const out = join(dirname(fileURLToPath(import.meta.url)), "software-adapter-report.json");
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(`wrote ${out}`);
