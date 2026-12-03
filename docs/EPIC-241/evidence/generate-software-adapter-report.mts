/**
 * SLICE-241-1/241-2 evidence generator. Uses only the synthetic portable
 * fixture corpus under packages/process-contracts/fixtures/v1/software;
 * no network, ledger, private keys, or production facts. Re-run from
 * hackathon/server: `bun docs/EPIC-241/evidence/generate-software-adapter-report.mts`.
 */
import canonicalize from "canonicalize";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { AssetRelationshipSchema } from "../../../../../packages/process-contracts/src/v1/asset-relationship.ts";
import {
  DocumentArtifactSchema,
  documentToEvidenceRef,
} from "../../../../../packages/process-contracts/src/v1/document-artifact.ts";
import { EvidenceRefSchema } from "../../../../../packages/process-contracts/src/v1/evidence-ref.ts";
import { PolicyRefSchema } from "../../../../../packages/process-contracts/src/v1/policy-ref.ts";
import { ProcessEventProjectionSchema } from "../../../../../packages/process-contracts/src/v1/process-event-projection.ts";
import { validateWorkflow } from "../../../../../packages/process-contracts/src/v1/workflow-validation.ts";
import { WorkflowDefinitionSchema } from "../../../../../packages/process-contracts/src/v1/workflow-definition.ts";
import {
  projectCiReport,
  projectCommit,
  projectRelease,
  projectReview,
  type SoftwareCiReportInput,
  type SoftwareCommitInput,
  type SoftwareReleaseInput,
  type SoftwareReviewInput,
} from "../../../src/server/lib/process/software/adapter.ts";

const evidenceDir = dirname(fileURLToPath(import.meta.url));
const serverRoot = join(evidenceDir, "../../..");
const repoRoot = join(serverRoot, "../..");
const fixtureRoot = join(repoRoot, "packages/process-contracts/fixtures/v1/software");

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(path, "utf8"));
const fixtureJson = (path: string): unknown => readJson(join(fixtureRoot, path));
const canonical = (value: unknown): string => {
  const out = canonicalize(value);
  if (out === undefined) throw new Error("fixture value is not canonicalizable");
  return out;
};
const portablePolicyHash = (value: unknown): string =>
  `0x${createHash("sha256")
    .update(`agentbadge.policy:${canonical(value)}`, "utf8")
    .digest("hex")}`;
const sha256FileHex = (path: string): string =>
  `0x${createHash("sha256").update(readFileSync(path)).digest("hex")}`;

const manifest = fixtureJson("manifest.json") as {
  schema: string;
  synthetic: boolean;
  fixtureSet: string;
  files: Record<string, string[]>;
};
const actors = fixtureJson("actors.json") as Record<string, unknown>;
const policy = fixtureJson("policy.release-gate.json") as {
  required: {
    ci: { projectionStatus: string; status: string };
    review: { projectionStatus: string; verdict: string };
  };
};
const policyRefInput = fixtureJson("policy-ref.release-gate.json");
const workflowInput = fixtureJson("workflow.software-development.json");
const lineageInput = fixtureJson("lineage.software-release.json") as unknown[];
const documents = {
  ci: fixtureJson("artifacts/ci-report.document.json"),
  ciFail: fixtureJson("artifacts/ci-report-fail.document.json"),
  release: fixtureJson("artifacts/release-manifest.document.json"),
};
const inputs = {
  commit: fixtureJson("inputs/commit.green.json") as SoftwareCommitInput,
  ciPass: fixtureJson("inputs/ci-pass.green.json") as SoftwareCiReportInput,
  ciFail: fixtureJson("inputs/ci-fail.branch.json") as SoftwareCiReportInput,
  reviewApprove: fixtureJson("inputs/review-approve.green.json") as SoftwareReviewInput,
  reviewReject: fixtureJson("inputs/review-request-changes.branch.json") as SoftwareReviewInput,
  release: fixtureJson("inputs/release.green.json") as SoftwareReleaseInput,
};

const workflowParsed = WorkflowDefinitionSchema.safeParse(workflowInput);
if (!workflowParsed.success) throw new Error("portable workflow fixture does not parse");
const workflow = workflowParsed.data;
const workflowRef = { workflowId: workflow.workflowId, version: workflow.version };
const projectionOptions = { workflowRef };

const [commitProjection, ciProjection, reviewProjection, releaseProjection] = await Promise.all([
  projectCommit(inputs.commit, projectionOptions),
  projectCiReport(inputs.ciPass, projectionOptions),
  projectReview(inputs.reviewApprove, projectionOptions),
  projectRelease(inputs.release, projectionOptions),
]);
const [ciFailProjection, reviewRejectProjection] = await Promise.all([
  projectCiReport(inputs.ciFail, projectionOptions),
  projectReview(inputs.reviewReject, projectionOptions),
]);
const rerun = await Promise.all([
  projectCommit(inputs.commit, projectionOptions),
  projectCiReport(inputs.ciPass, projectionOptions),
  projectReview(inputs.reviewApprove, projectionOptions),
  projectRelease(inputs.release, projectionOptions),
]);
const projections = [commitProjection, ciProjection, reviewProjection, releaseProjection];

const unresolvedCommit = await projectCommit({
  ...inputs.commit,
  author: "fixture:software:unknown-committer",
}, projectionOptions);
const evidenceRefs = projections.flatMap((p) =>
  Array.isArray(p.interpretation.domainData?.evidence)
    ? p.interpretation.domainData.evidence
    : []);
const serialized = JSON.stringify(projections).toLowerCase();

const edges = lineageInput.map((edge) => AssetRelationshipSchema.parse(edge));
const referenceType = (asset: { externalReferences: { referenceType: string }[] }) =>
  asset.externalReferences[0]?.referenceType;
const edgeByTypes = new Map(edges.map((edge) => [
  `${referenceType(edge.parentAssetRef)}→${referenceType(edge.childAssetRef)}`,
  edge,
]));
const commitAsset = commitProjection.interpretation.subjectRefs
  .find((asset) => referenceType(asset) === "commit");
const buildAsset = releaseProjection.interpretation.subjectRefs
  .find((asset) => referenceType(asset) === "build");
const releaseAsset = releaseProjection.interpretation.subjectRefs
  .find((asset) => referenceType(asset) === "release");
const commitToBuild = edgeByTypes.get("commit→build");
const buildToRelease = edgeByTypes.get("build→release");
const lineageMatchesProjections = Boolean(
  commitAsset && buildAsset && releaseAsset && commitToBuild && buildToRelease &&
  canonical(commitToBuild.parentAssetRef) === canonical(commitAsset) &&
  canonical(commitToBuild.childAssetRef) === canonical(buildAsset) &&
  canonical(buildToRelease.parentAssetRef) === canonical(buildAsset) &&
  canonical(buildToRelease.childAssetRef) === canonical(releaseAsset),
);

const ciDocument = DocumentArtifactSchema.parse(documents.ci);
const ciFailDocument = DocumentArtifactSchema.parse(documents.ciFail);
const releaseDocument = DocumentArtifactSchema.parse(documents.release);
const ciEvidenceMatches = canonical(ciProjection.interpretation.domainData?.evidence) ===
  canonical([documentToEvidenceRef(ciDocument)]);
const ciFailEvidenceMatches = canonical(ciFailProjection.interpretation.domainData?.evidence) ===
  canonical([documentToEvidenceRef(ciFailDocument)]);
const releaseEvidenceMatches = canonical(releaseProjection.interpretation.domainData?.evidence) ===
  canonical([documentToEvidenceRef(releaseDocument)]);
const documentContentDigestChecks = {
  ci: ciDocument.contentDigest.value === sha256FileHex(join(fixtureRoot, "artifacts/ci-report.content.json")),
  ciFail: ciFailDocument.contentDigest.value === sha256FileHex(join(fixtureRoot, "artifacts/ci-report-fail.content.json")),
  release: releaseDocument.contentDigest.value === sha256FileHex(join(fixtureRoot, "artifacts/release-manifest.content.json")),
};

const releaseGateSatisfied = (
  ci: typeof ciProjection,
  review: typeof reviewProjection,
) =>
  ci.mapping.status === policy.required.ci.projectionStatus &&
  ci.interpretation.domainData?.status === policy.required.ci.status &&
  review.mapping.status === policy.required.review.projectionStatus &&
  review.interpretation.domainData?.verdict === policy.required.review.verdict;

const fixtureFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(fixtureRoot);
  return out.sort();
};
const allFixtureFiles = fixtureFiles();
const allFixtureRelFiles = allFixtureFiles
  .map((path) => relative(fixtureRoot, path))
  .sort();
const jsonFixtureFiles = allFixtureFiles.filter((path) => path.endsWith(".json"));
const manifestListedJsonFiles = Object.values(manifest.files).flat().sort();
const corpusJsonFiles = allFixtureRelFiles
  .filter((path) => path.endsWith(".json") && path !== "manifest.json");
const forbiddenCorpusHits = jsonFixtureFiles.flatMap((path) => {
  const raw = readFileSync(path, "utf8");
  const forbidden = /supply-chain|shipment|custody|\bbatch\b|process\/adapters|econ-events|@agentbadge\/process-contracts/i;
  return forbidden.test(raw) ? [relative(fixtureRoot, path)] : [];
});
const secretLikeHits = allFixtureFiles.flatMap((path) => {
  const raw = readFileSync(path, "utf8");
  return /private[_ -]?key|mnemonic|seed phrase|secret/i.test(raw)
    ? [relative(fixtureRoot, path)]
    : [];
});
const policyRef = PolicyRefSchema.parse(policyRefInput);
const actorValues = Object.values(actors).flatMap((actor) =>
  (actor as { externalReferences: { referenceType: string; value: string }[] })
    .externalReferences
    .filter((ref) => ref.referenceType === "principal")
    .map((ref) => ref.value));

const writeJson = (path: string, value: unknown) => {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};
const projectionSummary = (p: typeof commitProjection) => ({
  sourceEvent: p.sourceEvent,
  stepType: p.interpretation.stepType,
  status: p.mapping.status,
  issueCodes: p.mapping.issues.map((issue) => issue.code),
  subjectRefTypes: p.interpretation.subjectRefs.map(referenceType),
  actorTypes: p.interpretation.actorRefs.map((actor) => actor.type),
});

const greenOut = join(evidenceDir, "software-adapter-green-projections.json");
const branchOut = join(evidenceDir, "software-adapter-branch-projections.json");
writeJson(greenOut, {
  schemaVersion: "epic-241-software-green-projections/1",
  synthetic: true,
  workflowRef,
  inputs: {
    commit: inputs.commit,
    ci: inputs.ciPass,
    review: inputs.reviewApprove,
    release: inputs.release,
  },
  projections: {
    commit: commitProjection,
    ci: ciProjection,
    review: reviewProjection,
    release: releaseProjection,
  },
});
writeJson(branchOut, {
  schemaVersion: "epic-241-software-branch-projections/1",
  synthetic: true,
  workflowRef,
  inputs: {
    ciFail: inputs.ciFail,
    reviewReject: inputs.reviewReject,
  },
  projections: {
    ciFail: ciFailProjection,
    reviewReject: reviewRejectProjection,
  },
});

const report = {
  schemaVersion: "epic-241-software-adapter-report/3",
  synthetic: true,
  syntheticMarker: "fixture:software:* conformance data only — no production adoption claim",
  fixture: {
    root: "packages/process-contracts/fixtures/v1/software",
    manifest,
    fileCount: allFixtureFiles.length,
    jsonFileCount: jsonFixtureFiles.length,
  },
  evidenceFiles: {
    greenProjections: {
      path: "software-adapter-green-projections.json",
      sha256: sha256FileHex(greenOut),
    },
    branchProjections: {
      path: "software-adapter-branch-projections.json",
      sha256: sha256FileHex(branchOut),
    },
  },
  adapter: {
    module: "src/server/lib/process/software/adapter.ts",
    directInput: true,
    ledgerAdapterRegistry: false,
    mappingVersion: "0.1.0",
  },
  workflow,
  policy: {
    definition: policy,
    ref: policyRef,
    recomputedHash: portablePolicyHash(policy),
    greenPathSatisfied: releaseGateSatisfied(ciProjection, reviewProjection),
    ciFailBranchSatisfied: releaseGateSatisfied(ciFailProjection, reviewProjection),
    reviewRejectBranchSatisfied: releaseGateSatisfied(ciProjection, reviewRejectProjection),
  },
  lineage: edges,
  projectionSummaries: {
    commit: projectionSummary(commitProjection),
    ci: projectionSummary(ciProjection),
    review: projectionSummary(reviewProjection),
    release: projectionSummary(releaseProjection),
    ciFail: projectionSummary(ciFailProjection),
    reviewReject: projectionSummary(reviewRejectProjection),
  },
  negativeProbe: {
    input: "unknown fixture committer",
    status: unresolvedCommit.mapping.status,
    issues: unresolvedCommit.mapping.issues,
  },
  checks: {
    portableManifestSynthetic: manifest.synthetic === true,
    portableManifestComplete: ["inputs", "workflow", "lineage", "policy", "actors", "artifacts"]
      .every((group) => (manifest.files[group]?.length ?? 0) > 0),
    manifestFileListMatchesJsonCorpus: canonical(manifestListedJsonFiles) === canonical(corpusJsonFiles),
    fixtureFilesJsonOrMarkdownOnly: allFixtureRelFiles
      .every((path) => path.endsWith(".json") || path.endsWith(".md")),
    workflowSchemaValid: workflowParsed.success,
    workflowDagIssues: validateWorkflow(workflow),
    workflowStepTypesMatchProjections: projections.map((p) => p.interpretation.stepType)
      .every((stepType, i) => stepType === workflow.steps[i]?.stepType),
    releaseStepPolicyRefMatches: canonical(
      workflow.steps.find((step) => step.stepId === "release")?.policyRefs,
    ) === canonical([policyRef]),
    policyHashMatchesPortableDigest: policyRef.hash === portablePolicyHash(policy),
    lineageSchemaValid: lineageInput.map((edge) => AssetRelationshipSchema.safeParse(edge).success),
    lineageReferenceTypes: edges.map((edge) =>
      `${referenceType(edge.parentAssetRef)}→${referenceType(edge.childAssetRef)}:${edge.relationType}`),
    lineageMatchesProjections,
    projectionSchemaValid: projections.map((p) => ProcessEventProjectionSchema.safeParse(p).success),
    branchProjectionSchemaValid: [ciFailProjection, reviewRejectProjection]
      .map((p) => ProcessEventProjectionSchema.safeParse(p).success),
    evidenceRefSchemaValid: evidenceRefs.map((e) => EvidenceRefSchema.safeParse(e).success),
    documentArtifactsSchemaValid: Object.values(documents)
      .map((document) => DocumentArtifactSchema.safeParse(document).success),
    documentContentDigestChecks,
    documentContentDigestsMatchBytes: Object.values(documentContentDigestChecks).every(Boolean),
    ciEvidenceMatchesDocumentArtifact: ciEvidenceMatches,
    ciFailEvidenceMatchesDocumentArtifact: ciFailEvidenceMatches,
    releaseEvidenceMatchesDocumentArtifact: releaseEvidenceMatches,
    deterministicRerunBitwiseEqual: projections.every((p, i) => JSON.stringify(p) === JSON.stringify(rerun[i])),
    allRequiredMappingsSupported: projections.every((p) => p.mapping.status === "SUPPORTED"),
    failBranchProjectionsSupportedButNotAccepted: ciFailProjection.mapping.status === "SUPPORTED" &&
      reviewRejectProjection.mapping.status === "SUPPORTED" &&
      !releaseGateSatisfied(ciFailProjection, reviewProjection) &&
      !releaseGateSatisfied(ciProjection, reviewRejectProjection),
    unresolvedActorIsPartial: unresolvedCommit.mapping.status === "PARTIAL",
    noShipmentBatchCustodySemantics: !/(shipment|batch|custody|supply-chain)/.test(serialized),
    fixtureCorpusIsolationNoForbiddenHits: forbiddenCorpusHits.length === 0,
    fixtureCorpusForbiddenHits: forbiddenCorpusHits,
    fixtureActorsSyntheticMarked: actorValues.length > 0 &&
      actorValues.every((value) => value.startsWith("fixture:software:")),
    noPrivateKeyLikeMaterialHits: secretLikeHits.length === 0,
    privateKeyLikeMaterialHits: secretLikeHits,
    reviewAttestationDeclaredOnly: reviewProjection.interpretation.domainData?.attestationVerification === "declared-only",
    softwareModuleImportIsolation: [
      "src/server/lib/process/software/adapter.ts",
      "src/server/lib/process/software/helpers.ts",
      "src/server/lib/process/software/types.ts",
    ].every((file) => {
      const imports = (readFileSync(join(serverRoot, file), "utf8").match(/^import[\s\S]*?;$/gm) ?? []).join("\n");
      return !/(econ-events|process\/adapters|supply-chain|@agentbadge\/process-contracts)/.test(imports);
    }),
  },
};
const out = join(evidenceDir, "software-adapter-report.json");
writeJson(out, report);
console.log(`wrote ${out}`);
