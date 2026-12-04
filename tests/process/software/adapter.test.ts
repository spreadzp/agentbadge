/**
 * SLICE-241-1: software direct-input adapter — commit/CI/review/release
 * software-native inputs → ProcessEventProjection. Fixture data is synthetic
 * conformance data only (fixture:software:*), never production evidence.
 */
import canonicalize from "canonicalize";
import { readFileSync } from "node:fs";
import { keccak256, stringToHex } from "viem";
import { describe, expect, it } from "vitest";

import { ProcessEventProjectionSchema } from "../../../../../packages/process-contracts/src/v1/process-event-projection.ts";
import { EvidenceRefSchema } from "../../../../../packages/process-contracts/src/v1/evidence-ref.ts";
import { validateWorkflow } from "../../../../../packages/process-contracts/src/v1/workflow-validation.ts";
import { WorkflowDefinitionSchema } from "../../../../../packages/process-contracts/src/v1/workflow-definition.ts";
import { createActorResolver } from "../../../src/server/lib/process/resolver/actor-resolver";
import {
  projectCiReport,
  projectCommit,
  projectRelease,
  projectReview,
  type SoftwareCiReportInput,
  type SoftwareCommitInput,
  type SoftwareReleaseInput,
  type SoftwareReviewInput,
} from "../../../src/server/lib/process/software/adapter";

const COMMIT_SHA = "a".repeat(40);
const DIFF_DIGEST = `0x${"d".repeat(64)}`;
const REPORT_DIGEST = `0x${"c".repeat(64)}`;
const RELEASE_DIGEST = `0x${"e".repeat(64)}`;

const spec = {
  id: "fixture-software-spec-v1",
  digest: `0x${"5".repeat(64)}`,
  digestAlgorithm: "sha256",
};

const commitInput: SoftwareCommitInput = {
  spec,
  repo: "fixture-software/repo",
  sha: COMMIT_SHA,
  author: "fixture:software:committer",
  branch: "main",
  message: "fixture synthetic commit",
  files: ["src/index.ts", "tests/index.test.ts"],
  at: "2026-12-03T12:00:00.000Z",
};

const ciInput: SoftwareCiReportInput = {
  spec,
  commitSha: COMMIT_SHA,
  buildId: "fixture-build-42",
  status: "pass",
  testsSummary: { total: 12, passed: 12, failed: 0 },
  artifacts: [
    {
      name: "fixture-test-report.json",
      digest: REPORT_DIGEST,
      digestAlgorithm: "sha256",
      uri: "ipfs://fixture-software-ci-report",
    },
  ],
  issuer: "fixture:software:ci-system",
  reportDigest: REPORT_DIGEST,
  reportDigestAlgorithm: "sha256",
  reportUri: "ipfs://fixture-software-ci-report",
  at: "2026-12-03T12:05:00.000Z",
};

const reviewInput: SoftwareReviewInput = {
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

const releaseInput: SoftwareReleaseInput = {
  spec,
  commitSha: COMMIT_SHA,
  buildId: "fixture-build-42",
  tag: "v0.1.0-fixture",
  digest: RELEASE_DIGEST,
  digestAlgorithm: "sha256",
  artifacts: [
    {
      name: "fixture-dist.tar.gz",
      digest: RELEASE_DIGEST,
      digestAlgorithm: "sha256",
      uri: "ipfs://fixture-software-release-manifest",
    },
  ],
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

const resolver = () => createActorResolver();
const inputDigest = (input: unknown) => {
  const canonical = canonicalize(input);
  if (canonical === undefined) throw new Error("fixture is not canonicalizable");
  return keccak256(stringToHex(canonical));
};

const projectionOptions = {
  resolver: resolver(),
  workflowRef: { workflowId: workflow.workflowId, version: workflow.version },
};

const expectSchemaValid = (projection: unknown) => {
  const parsed = ProcessEventProjectionSchema.safeParse(projection);
  expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
};

describe("software direct-input adapter (SLICE-241-1)", () => {
  it("projectCommit maps software-native commit metadata to a supported commit projection", async () => {
    const projection = await projectCommit(commitInput, projectionOptions);

    expectSchemaValid(projection);
    expect(projection.mapping).toEqual({
      adapter: "software",
      version: "0.1.0",
      status: "SUPPORTED",
      issues: [],
    });
    expect(projection.sourceEvent).toEqual({
      spec: "software-input/1",
      id: inputDigest(commitInput),
      source: "software",
      sourceId: COMMIT_SHA,
      seq: 1,
    });
    expect(projection.interpretation.stepType).toBe("software.commit");
    expect(projection.interpretation.workflowRef).toEqual(projectionOptions.workflowRef);

    const [specAsset, commitAsset] = projection.interpretation.subjectRefs;
    for (const asset of [specAsset, commitAsset]) {
      expect(asset?.assetType).toBe("digital.artifact");
      expect(asset?.domain).toBe("software");
      expect(asset?.externalReferences[0]?.namespace).toBe("agentbadge:software");
    }
    expect(specAsset?.externalReferences[0]).toMatchObject({
      referenceType: "spec",
      value: spec.id,
    });
    expect(commitAsset?.externalReferences[0]).toMatchObject({
      referenceType: "commit",
      value: COMMIT_SHA,
    });
    expect(commitAsset?.contentDigest).toEqual({ algorithm: "git-sha1", value: COMMIT_SHA });

    expect(projection.interpretation.actorRefs).toHaveLength(1);
    expect(projection.interpretation.actorRefs[0]?.type).toBe("HUMAN");
    expect(projection.interpretation.actorRefs[0]?.externalReferences[0]).toEqual({
      namespace: "agentbadge:system",
      referenceType: "principal",
      value: "fixture:software:committer",
    });
    expect(projection.interpretation.domainData?.repo).toBe("fixture-software/repo");
    expect(projection.interpretation.domainData?.files).toEqual(commitInput.files);
  });

  it("projectCiReport maps CI to software.ci with document evidence and explicit digest algorithm", async () => {
    const projection = await projectCiReport(ciInput, projectionOptions);

    expectSchemaValid(projection);
    expect(projection.mapping.status).toBe("SUPPORTED");
    expect(projection.sourceEvent).toMatchObject({
      spec: "software-input/1",
      source: "software",
      sourceId: "fixture-build-42",
      seq: 2,
    });
    expect(projection.sourceEvent.id).toBe(inputDigest(ciInput));
    expect(projection.interpretation.stepType).toBe("software.ci");

    const refTypes = projection.interpretation.subjectRefs.map(
      (asset) => asset.externalReferences[0]?.referenceType,
    );
    expect(refTypes).toEqual(["spec", "commit", "build"]);
    const build = projection.interpretation.subjectRefs[2];
    expect(build?.externalReferences[0]?.value).toBe("fixture-build-42");

    const evidence = projection.interpretation.domainData?.evidence as unknown[];
    expect(Array.isArray(evidence)).toBe(true);
    expect(evidence).toHaveLength(1);
    expect(EvidenceRefSchema.safeParse(evidence[0]).success).toBe(true);
    expect(projection.interpretation.actorRefs[0]?.type).toBe("SERVICE");
    expect(evidence[0]).toMatchObject({
      type: "document",
      hash: REPORT_DIGEST,
      uri: "ipfs://fixture-software-ci-report",
    });
    expect(projection.interpretation.domainData?.evidenceDigest).toEqual({
      algorithm: "sha256",
      value: REPORT_DIGEST,
    });
  });

  it("projectReview maps review attestation to signature evidence without crypto-verification claims", async () => {
    const projection = await projectReview(reviewInput, projectionOptions);

    expectSchemaValid(projection);
    expect(projection.mapping.status).toBe("SUPPORTED");
    expect(projection.sourceEvent).toMatchObject({
      sourceId: "fixture-review-7",
      seq: 3,
    });
    expect(projection.interpretation.stepType).toBe("software.review");

    const evidence = projection.interpretation.domainData?.evidence as unknown[];
    expect(evidence).toHaveLength(1);
    expect(EvidenceRefSchema.safeParse(evidence[0]).success).toBe(true);
    expect(projection.interpretation.actorRefs[0]?.type).toBe("HUMAN");
    expect(evidence[0]).toMatchObject({ type: "signature" });
    expect(projection.interpretation.domainData?.attestationVerification).toBe("declared-only");
    expect(JSON.stringify(projection)).not.toContain("cryptographically verified");
    expect(JSON.stringify(projection)).not.toContain("signatureValid");
  });

  it("projectRelease maps release to software.release with release asset, document evidence, and full lineage refs", async () => {
    const projection = await projectRelease(releaseInput, projectionOptions);

    expectSchemaValid(projection);
    expect(projection.mapping.status).toBe("SUPPORTED");
    expect(projection.sourceEvent).toMatchObject({
      sourceId: "v0.1.0-fixture",
      seq: 4,
    });
    expect(projection.interpretation.stepType).toBe("software.release");

    const refs = projection.interpretation.subjectRefs.map(
      (asset) => asset.externalReferences[0]?.referenceType,
    );
    expect(refs).toEqual(["spec", "commit", "build", "release"]);
    const release = projection.interpretation.subjectRefs[3];
    expect(release?.externalReferences[0]?.value).toBe("v0.1.0-fixture");
    expect(release?.contentDigest).toEqual({ algorithm: "sha256", value: RELEASE_DIGEST });

    const evidence = projection.interpretation.domainData?.evidence as unknown[];
    expect(evidence).toHaveLength(1);
    expect(EvidenceRefSchema.safeParse(evidence[0]).success).toBe(true);
    expect(projection.interpretation.actorRefs[0]?.type).toBe("SERVICE");
    expect(evidence[0]).toMatchObject({
      type: "document",
      hash: RELEASE_DIGEST,
      uri: "ipfs://fixture-software-release-manifest",
    });
  });

  it("deterministic: same input bytes produce bit-for-bit identical projections", async () => {
    const projections = await Promise.all([
      projectCommit(commitInput, projectionOptions),
      projectCommit(commitInput, projectionOptions),
      projectCiReport(ciInput, projectionOptions),
      projectCiReport(ciInput, projectionOptions),
      projectReview(reviewInput, projectionOptions),
      projectReview(reviewInput, projectionOptions),
      projectRelease(releaseInput, projectionOptions),
      projectRelease(releaseInput, projectionOptions),
    ]);
    for (let i = 0; i < projections.length; i += 2) {
      expect(projections[i + 1]).toEqual(projections[i]);
      expect(JSON.stringify(projections[i + 1])).toBe(JSON.stringify(projections[i]));
    }
  });

  it("unknown author/reviewer resolves to PARTIAL with ACTOR_UNRESOLVED, never silent SUPPORTED", async () => {
    const unknownCommit = await projectCommit(
      { ...commitInput, author: "fixture:software:unknown-committer" },
      projectionOptions,
    );
    expectSchemaValid(unknownCommit);
    expect(unknownCommit.mapping.status).toBe("PARTIAL");
    expect(unknownCommit.mapping.issues).toEqual([
      {
        code: "ACTOR_UNRESOLVED",
        field: "author",
        message: "fixture:software:unknown-committer",
      },
    ]);

    const unknownReview = await projectReview(
      { ...reviewInput, reviewer: "fixture:software:unknown-reviewer" },
      projectionOptions,
    );
    expectSchemaValid(unknownReview);
    expect(unknownReview.mapping.status).toBe("PARTIAL");
    expect(unknownReview.mapping.issues).toEqual([
      {
        code: "ACTOR_UNRESOLVED",
        field: "reviewer",
        message: "fixture:software:unknown-reviewer",
      },
    ]);
  });

  it("software projections contain no shipment/batch/custody semantics", async () => {
    const projections = await Promise.all([
      projectCommit(commitInput, projectionOptions),
      projectCiReport(ciInput, projectionOptions),
      projectReview(reviewInput, projectionOptions),
      projectRelease(releaseInput, projectionOptions),
    ]);
    for (const projection of projections) {
      const serialized = JSON.stringify(projection).toLowerCase();
      expect(serialized).not.toContain("shipment");
      expect(serialized).not.toContain("batch");
      expect(serialized).not.toContain("custody");
      expect(serialized).not.toContain("supply-chain");
    }
  });

  it("minimal WorkflowDefinition commit → ci → review → release is schema-valid DAG and matches adapter stepTypes", async () => {
    const parsed = WorkflowDefinitionSchema.safeParse(workflow);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
    if (!parsed.success) return;
    expect(validateWorkflow(parsed.data)).toEqual([]);

    const projections = await Promise.all([
      projectCommit(commitInput, projectionOptions),
      projectCiReport(ciInput, projectionOptions),
      projectReview(reviewInput, projectionOptions),
      projectRelease(releaseInput, projectionOptions),
    ]);
    expect(projections.map((p) => p.interpretation.stepType)).toEqual(
      workflow.steps.map((s) => s.stepType),
    );
  });

  it("adapter is a direct-input module and is not wired into the ledger adapter registry", () => {
    const registrySource = readFileSync("src/server/lib/process/adapters/index.ts", "utf8");
    expect(registrySource).not.toContain("process/software/adapter");
    expect(registrySource).not.toContain("createSoftware");
  });

  it("adapter module graph has no econ-events or supply-chain coupling", () => {
    for (const file of [
      "src/server/lib/process/software/adapter.ts",
      "src/server/lib/process/software/helpers.ts",
      "src/server/lib/process/software/types.ts",
    ]) {
      const imports = (readFileSync(file, "utf8").match(/^import[\s\S]*?;$/gm) ?? []).join("\n");
      expect(imports).not.toContain("econ-events");
      expect(imports).not.toContain("process/adapters");
      expect(imports).not.toContain("supply-chain");
    }
  });
});
