/**
 * SLICE-241-3 fixture/dependency harness — shared by vitest and the evidence
 * generator. Reads the portable corpus read-only; no network or production data.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ActorRefSchema } from "../../../../../packages/process-contracts/src/v1/actor-ref.ts";
import { AssetRefSchema } from "../../../../../packages/process-contracts/src/v1/asset-ref.ts";
import { AssetRelationshipSchema } from "../../../../../packages/process-contracts/src/v1/asset-relationship.ts";
import { DocumentArtifactSchema } from "../../../../../packages/process-contracts/src/v1/document-artifact.ts";
import { PolicyRefSchema } from "../../../../../packages/process-contracts/src/v1/policy-ref.ts";
import { ProcessEventProjectionSchema } from "../../../../../packages/process-contracts/src/v1/process-event-projection.ts";
import { ProcessStepSchema } from "../../../../../packages/process-contracts/src/v1/process-step.ts";
import { StateTransitionCommitmentSchema } from "../../../../../packages/process-contracts/src/v1/state-transition-commitment.ts";
import { validateWorkflow } from "../../../../../packages/process-contracts/src/v1/workflow-validation.ts";
import { WorkflowDefinitionSchema } from "../../../../../packages/process-contracts/src/v1/workflow-definition.ts";
import {
  checkVector,
  loadVectors,
} from "../../../../../packages/process-contracts/scripts/verify-vectors.ts";
import { createActorResolver } from "../../../src/server/lib/process/resolver/actor-resolver";
import { createCommitmentSigner } from "../../../src/server/lib/process/commitment/commitment-signer";
import type {
  SoftwareConformanceDeps,
  SoftwareConformanceFixture,
  SchemaPort,
} from "../../../src/server/lib/process/software/conformance-types";
import { TEST_KEY, CHAIN } from "../hardening-fixtures";

const FIXTURE_ROOT = join(
  import.meta.dirname,
  "../../../../../packages/process-contracts/fixtures/v1/software",
);
const PACKAGE_ROOT = join(import.meta.dirname, "../../../../../packages/process-contracts");

const readJson = (relative: string) =>
  JSON.parse(readFileSync(join(FIXTURE_ROOT, relative), "utf8")) as never;
const readBytes = (relative: string): Uint8Array =>
  readFileSync(join(FIXTURE_ROOT, relative));

export const loadSoftwareConformanceFixture = (): SoftwareConformanceFixture => ({
  manifest: readJson("manifest.json"),
  actors: readJson("actors.json"),
  workflow: readJson("workflow.software-development.json"),
  policy: readJson("policy.release-gate.json"),
  policyRef: readJson("policy-ref.release-gate.json"),
  lineage: readJson("lineage.software-release.json"),
  inputs: {
    commit: readJson("inputs/commit.green.json"),
    ciPass: readJson("inputs/ci-pass.green.json"),
    ciFail: readJson("inputs/ci-fail.branch.json"),
    reviewApprove: readJson("inputs/review-approve.green.json"),
    reviewReject: readJson("inputs/review-request-changes.branch.json"),
    release: readJson("inputs/release.green.json"),
  },
  documents: {
    ci: readJson("artifacts/ci-report.document.json"),
    ciFail: readJson("artifacts/ci-report-fail.document.json"),
    release: readJson("artifacts/release-manifest.document.json"),
  },
  artifactContents: {
    ci: readBytes("artifacts/ci-report.content.json"),
    ciFail: readBytes("artifacts/ci-report-fail.content.json"),
    release: readBytes("artifacts/release-manifest.content.json"),
  },
});

const schemaPort = <T>(schema: { safeParse: (value: unknown) => unknown }): SchemaPort<T> =>
  schema as SchemaPort<T>;

const verifyReferenceVectors = () => {
  const vectors = loadVectors(PACKAGE_ROOT);
  const failures: string[] = [];
  let checked = 0;
  for (const [file, list] of vectors) {
    for (const vector of list) {
      checked += 1;
      for (const problem of checkVector(vector)) {
        failures.push(`${file}:${vector.id}: ${problem}`);
      }
    }
  }
  return { checked, failures };
};

export const conformanceDeps = (): SoftwareConformanceDeps => ({
  resolver: createActorResolver(),
  signer: createCommitmentSigner(TEST_KEY, CHAIN),
  contracts: {
    actorRef: schemaPort(ActorRefSchema),
    assetRef: schemaPort(AssetRefSchema),
    assetRelationship: schemaPort(AssetRelationshipSchema),
    documentArtifact: schemaPort(DocumentArtifactSchema),
    policyRef: schemaPort(PolicyRefSchema),
    processEventProjection: schemaPort(ProcessEventProjectionSchema),
    processStep: schemaPort(ProcessStepSchema),
    stateTransitionCommitment: schemaPort(StateTransitionCommitmentSchema),
    workflowDefinition: schemaPort(WorkflowDefinitionSchema),
    validateWorkflow,
  },
  verifyReferenceVectors,
});

