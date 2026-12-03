/**
 * SLICE-241-2: portable software conformance fixture.
 *
 * The portable corpus is static/zero-IO and synthetic-only. These tests are
 * the executable expectations: they read it read-only, run the SLICE-241-1
 * direct-input adapter, and prove green/fail branches plus lineage without
 * linking server runtime code to @agentbadge/process-contracts.
 */
import canonicalize from "canonicalize";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ActorRefSchema } from "../../../../../packages/process-contracts/src/v1/actor-ref.ts";
import { AssetRelationshipSchema } from "../../../../../packages/process-contracts/src/v1/asset-relationship.ts";
import {
  DocumentArtifactSchema,
  documentToEvidenceRef,
} from "../../../../../packages/process-contracts/src/v1/document-artifact.ts";
import { PolicyRefSchema } from "../../../../../packages/process-contracts/src/v1/policy-ref.ts";
import { ProcessEventProjectionSchema } from "../../../../../packages/process-contracts/src/v1/process-event-projection.ts";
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

const FIXTURE_ROOT = join(
  import.meta.dirname,
  "../../../../../packages/process-contracts/fixtures/v1/software",
);

const readJson = (relative: string) =>
  JSON.parse(readFileSync(join(FIXTURE_ROOT, relative), "utf8")) as never;

const listFixtureFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string, prefix = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, rel);
      else out.push(rel);
    }
  };
  walk(FIXTURE_ROOT);
  return out.sort();
};

const canonical = (value: unknown): string => {
  const out = canonicalize(value);
  if (out === undefined) throw new Error("fixture value is not canonicalizable");
  return out;
};

const manifest = readJson("manifest.json") as {
  schema: string;
  synthetic: boolean;
  fixtureSet: string;
  files: Record<string, string[]>;
};
const actors = readJson("actors.json") as Record<string, unknown>;
const workflowInput = readJson("workflow.software-development.json");
const policy = readJson("policy.release-gate.json") as {
  required: {
    ci: { projectionStatus: string; status: string };
    review: { projectionStatus: string; verdict: string };
  };
};
const policyRefInput = readJson("policy-ref.release-gate.json");
const lineageInput = readJson("lineage.software-release.json") as unknown[];
const inputs = {
  commit: readJson("inputs/commit.green.json") as SoftwareCommitInput,
  ciPass: readJson("inputs/ci-pass.green.json") as SoftwareCiReportInput,
  ciFail: readJson("inputs/ci-fail.branch.json") as SoftwareCiReportInput,
  reviewApprove: readJson("inputs/review-approve.green.json") as SoftwareReviewInput,
  reviewReject: readJson("inputs/review-request-changes.branch.json") as SoftwareReviewInput,
  release: readJson("inputs/release.green.json") as SoftwareReleaseInput,
};
const documents = {
  ci: readJson("artifacts/ci-report.document.json"),
  ciFail: readJson("artifacts/ci-report-fail.document.json"),
  release: readJson("artifacts/release-manifest.document.json"),
};

const workflow = WorkflowDefinitionSchema.parse(workflowInput);
const workflowRef = { workflowId: workflow.workflowId, version: workflow.version };
const resolver = createActorResolver();
const options = { resolver, workflowRef };

const runGreenPath = async () => Promise.all([
  projectCommit(inputs.commit, options),
  projectCiReport(inputs.ciPass, options),
  projectReview(inputs.reviewApprove, options),
  projectRelease(inputs.release, options),
]);

const projectionEvidence = (projection: unknown) => {
  const domainData = (projection as {
    interpretation: { domainData?: { evidence?: unknown[] } };
  }).interpretation.domainData;
  return domainData?.evidence ?? [];
};

const portablePolicyHash = (value: unknown) =>
  `0x${createHash("sha256")
    .update(`agentbadge.policy:${canonical(value)}`, "utf8")
    .digest("hex")}`;

const sha256FileHex = (relative: string) =>
  `0x${createHash("sha256")
    .update(readFileSync(join(FIXTURE_ROOT, relative)))
    .digest("hex")}`;

describe("portable software fixture corpus (SLICE-241-2)", () => {
  it("is explicitly synthetic, zero-network-by-construction, and carries the expected file groups", () => {
    expect(manifest.schema).toBe("software-fixture-manifest/1");
    expect(manifest.synthetic).toBe(true);
    expect(manifest.fixtureSet).toBe("software-development-conformance");
    for (const group of ["inputs", "workflow", "lineage", "policy", "actors", "artifacts"]) {
      expect(manifest.files[group]?.length, group).toBeGreaterThan(0);
    }
    const readme = readFileSync(join(FIXTURE_ROOT, "README.md"), "utf8");
    expect(readme).toMatch(/synthetic/i);
    expect(readme).toMatch(/no production adoption claim/i);
    expect(readme).toMatch(/zero-IO/i);

    const files = listFixtureFiles();
    expect(files.every((path) => path.endsWith(".json") || path.endsWith(".md"))).toBe(true);
    const manifestJsonFiles = Object.values(manifest.files).flat().sort();
    expect(manifestJsonFiles).toEqual(files.filter((path) => path.endsWith(".json") && path !== "manifest.json"));
  });

  it("uses schema-valid universal actors, workflow, policy ref, lineage, and document artifacts", () => {
    for (const actor of Object.values(actors)) {
      expect(ActorRefSchema.safeParse(actor).success).toBe(true);
    }

    expect(validateWorkflow(workflow)).toEqual([]);
    expect(workflow.domain).toBe("software");
    expect(workflow.steps.map((s) => s.stepType)).toEqual([
      "software.commit",
      "software.ci",
      "software.review",
      "software.release",
    ]);

    const policyRef = PolicyRefSchema.parse(policyRefInput);
    expect(policyRef.hash).toBe(portablePolicyHash(policy));
    expect(workflow.steps.find((s) => s.stepId === "release")?.policyRefs).toEqual([policyRef]);

    for (const edge of lineageInput) {
      expect(AssetRelationshipSchema.safeParse(edge).success).toBe(true);
    }
    for (const document of Object.values(documents)) {
      expect(DocumentArtifactSchema.safeParse(document).success).toBe(true);
    }
    expect((documents.ci as { contentDigest: { value: string } }).contentDigest.value)
      .toBe(sha256FileHex("artifacts/ci-report.content.json"));
    expect((documents.ciFail as { contentDigest: { value: string } }).contentDigest.value)
      .toBe(sha256FileHex("artifacts/ci-report-fail.content.json"));
    expect((documents.release as { contentDigest: { value: string } }).contentDigest.value)
      .toBe(sha256FileHex("artifacts/release-manifest.content.json"));
  });

  it("runs the complete green commit → ci pass → review approve → release scenario as SUPPORTED", async () => {
    const projections = await runGreenPath();
    expect(projections).toHaveLength(4);
    for (const [index, projection] of projections.entries()) {
      expect(ProcessEventProjectionSchema.safeParse(projection).success).toBe(true);
      expect(projection.mapping).toEqual({
        adapter: "software",
        version: "0.1.0",
        status: "SUPPORTED",
        issues: [],
      });
      expect(projection.sourceEvent.seq).toBe(index + 1);
      expect(projection.interpretation.stepType).toBe(workflow.steps[index]?.stepType);
      expect(projection.interpretation.workflowRef).toEqual(workflowRef);
    }
    expect(projections[0]?.interpretation.actorRefs).toEqual([actors.committer]);
    expect(projections[1]?.interpretation.actorRefs).toEqual([actors.ciSystem]);
    expect(projections[2]?.interpretation.actorRefs).toEqual([actors.reviewer]);
    expect(projections[3]?.interpretation.actorRefs).toEqual([actors.releaseIssuer]);
  });

  it("matches portable asset lineage transitively from commit asset through build to release asset", async () => {
    const [commitProjection, , , releaseProjection] = await runGreenPath();
    const edges = lineageInput.map((edge) => AssetRelationshipSchema.parse(edge));
    for (const edge of edges) {
      expect(edge.relationType).toBe("DERIVED_FROM");
      expect(edge.parentAssetRef.assetType).toBe("digital.artifact");
      expect(edge.childAssetRef.assetType).toBe("digital.artifact");
      expect(edge.parentAssetRef.domain).toBe("software");
      expect(edge.childAssetRef.domain).toBe("software");
    }

    const refType = (asset: { externalReferences: { referenceType: string }[] }) =>
      asset.externalReferences[0]?.referenceType;
    const byParentChild = new Map(edges.map((edge) => [
      `${refType(edge.parentAssetRef)}→${refType(edge.childAssetRef)}`,
      edge,
    ]));
    expect([...byParentChild.keys()].sort()).toEqual([
      "build→release",
      "commit→build",
      "spec→commit",
    ]);

    const commitAsset = commitProjection.interpretation.subjectRefs
      .find((asset) => refType(asset) === "commit");
    const releaseSubjects = releaseProjection.interpretation.subjectRefs;
    const buildAsset = releaseSubjects.find((asset) => refType(asset) === "build");
    const releaseAsset = releaseSubjects.find((asset) => refType(asset) === "release");
    expect(commitAsset).toBeDefined();
    expect(buildAsset).toBeDefined();
    expect(releaseAsset).toBeDefined();

    const commitToBuild = byParentChild.get("commit→build");
    const buildToRelease = byParentChild.get("build→release");
    expect(canonical(commitToBuild?.parentAssetRef)).toBe(canonical(commitAsset));
    expect(canonical(commitToBuild?.childAssetRef)).toBe(canonical(buildAsset));
    expect(canonical(buildToRelease?.parentAssetRef)).toBe(canonical(buildAsset));
    expect(canonical(buildToRelease?.childAssetRef)).toBe(canonical(releaseAsset));
  });

  it("matches CI/release document artifacts to the EvidenceRef links emitted by the adapter", async () => {
    const [, ciProjection, , releaseProjection] = await runGreenPath();
    const ciEvidence = documentToEvidenceRef(DocumentArtifactSchema.parse(documents.ci));
    const releaseEvidence = documentToEvidenceRef(DocumentArtifactSchema.parse(documents.release));
    expect(projectionEvidence(ciProjection)).toEqual([ciEvidence]);
    expect(projectionEvidence(releaseProjection)).toEqual([releaseEvidence]);

    const ciFailProjection = await projectCiReport(inputs.ciFail, options);
    const ciFailEvidence = documentToEvidenceRef(DocumentArtifactSchema.parse(documents.ciFail));
    expect(projectionEvidence(ciFailProjection)).toEqual([ciFailEvidence]);
  });

  it("keeps fail-branch inputs executable without treating failure semantics as acceptance", async () => {
    const [ciPassProjection, ciFailProjection] = await Promise.all([
      projectCiReport(inputs.ciPass, options),
      projectCiReport(inputs.ciFail, options),
    ]);
    const [reviewApproveProjection, reviewRejectProjection] = await Promise.all([
      projectReview(inputs.reviewApprove, options),
      projectReview(inputs.reviewReject, options),
    ]);

    for (const projection of [
      ciPassProjection,
      ciFailProjection,
      reviewApproveProjection,
      reviewRejectProjection,
    ]) {
      expect(ProcessEventProjectionSchema.safeParse(projection).success).toBe(true);
      expect(projection.mapping.status).toBe("SUPPORTED");
    }
    expect(ciPassProjection.interpretation.domainData?.status).toBe("pass");
    expect(ciFailProjection.interpretation.domainData?.status).toBe("fail");
    expect(reviewApproveProjection.interpretation.domainData?.verdict).toBe("approve");
    expect(reviewRejectProjection.interpretation.domainData?.verdict).toBe("request-changes");

    const gateInput = (
      ciInput: typeof inputs.ciPass,
      reviewInput: typeof inputs.reviewApprove,
      ciStatus: string,
      reviewStatus: string,
    ) => ({
      ci: { projectionStatus: ciStatus, status: ciInput.status },
      review: { projectionStatus: reviewStatus, verdict: reviewInput.verdict },
    });
    const satisfies = (actual: ReturnType<typeof gateInput>) =>
      actual.ci.projectionStatus === policy.required.ci.projectionStatus &&
      actual.ci.status === policy.required.ci.status &&
      actual.review.projectionStatus === policy.required.review.projectionStatus &&
      actual.review.verdict === policy.required.review.verdict;
    expect(satisfies(gateInput(
      inputs.ciPass,
      inputs.reviewApprove,
      ciPassProjection.mapping.status,
      reviewApproveProjection.mapping.status,
    ))).toBe(true);
    expect(satisfies(gateInput(
      inputs.ciFail,
      inputs.reviewApprove,
      ciFailProjection.mapping.status,
      reviewApproveProjection.mapping.status,
    ))).toBe(false);
    expect(satisfies(gateInput(
      inputs.ciPass,
      inputs.reviewReject,
      ciPassProjection.mapping.status,
      reviewRejectProjection.mapping.status,
    ))).toBe(false);
  });

  it("is deterministic across repeated adapter runs", async () => {
    const first = await runGreenPath();
    const second = await runGreenPath();
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("grep-guards isolation: no supply-chain semantics or module imports inside the portable corpus", () => {
    const entries: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else entries.push(path);
      }
    };
    walk(FIXTURE_ROOT);
    const jsonFiles = entries.filter((path) => path.endsWith(".json"));
    expect(jsonFiles.length).toBeGreaterThan(0);
    for (const path of jsonFiles) {
      const raw = readFileSync(path, "utf8");
      expect(raw, path).not.toMatch(/supply-chain|shipment|custody|\bbatch\b/i);
      expect(raw, path).not.toMatch(/process\/adapters|econ-events|@agentbadge\/process-contracts/);
    }
  });

  it("contains no private-key-shaped fields/secrets and marks every software actor as fixture-only", () => {
    const entries: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else entries.push(path);
      }
    };
    walk(FIXTURE_ROOT);
    for (const path of entries) {
      const raw = readFileSync(path, "utf8");
      expect(raw, path).not.toMatch(/private[_ -]?key|mnemonic|seed phrase|secret/i);
    }
    for (const actor of Object.values(actors) as {
      externalReferences: { referenceType: string; value: string }[];
    }[]) {
      const principal = actor.externalReferences.find((ref) => ref.referenceType === "principal");
      expect(principal?.value).toMatch(/^fixture:software:/);
    }
  });
});
