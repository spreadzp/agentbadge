/** SLICE-241-3 types — software conformance fixture, injected ports, report. */
import type { ActorResolver } from "../resolver/actor-resolver";
import type { CommitmentSigner } from "../commitment/commitment-signer";
import type { StateTransitionCommitment } from "../commitment/artifact";
import type {
  SoftwareCiReportInput,
  SoftwareCommitInput,
  SoftwareReleaseInput,
  SoftwareReviewInput,
} from "./types";

export interface SchemaPort<T = unknown> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error?: { issues?: { message: string }[] } };
}

export interface WorkflowDefinitionLike {
  workflowId: string;
  version: string;
  domain: string;
  steps: {
    stepId: string;
    stepType: string;
    dependsOn: string[];
    policyRefs: unknown[];
  }[];
}

export interface SoftwareConformanceContracts {
  actorRef: SchemaPort;
  assetRef: SchemaPort;
  assetRelationship: SchemaPort;
  documentArtifact: SchemaPort;
  policyRef: SchemaPort;
  processEventProjection: SchemaPort;
  processStep: SchemaPort;
  stateTransitionCommitment: SchemaPort;
  workflowDefinition: SchemaPort<WorkflowDefinitionLike>;
  validateWorkflow(workflow: WorkflowDefinitionLike): { code: string; message: string }[];
}

export interface SoftwareConformanceFixture {
  manifest: {
    schema: string;
    synthetic: boolean;
    fixtureSet: string;
    files: Record<string, string[]>;
  };
  actors: Record<string, unknown>;
  workflow: unknown;
  policy: {
    required: {
      ci: { projectionStatus: string; status: string };
      review: { projectionStatus: string; verdict: string };
    };
    transition: { fromState: string; toState: string };
  };
  policyRef: { policyId?: string; version: string; uri: string; hash: string };
  lineage: unknown[];
  inputs: {
    commit: SoftwareCommitInput;
    ciPass: SoftwareCiReportInput;
    ciFail: SoftwareCiReportInput;
    reviewApprove: SoftwareReviewInput;
    reviewReject: SoftwareReviewInput;
    release: SoftwareReleaseInput;
  };
  documents: {
    ci: unknown;
    ciFail: unknown;
    release: unknown;
  };
  /** Exact committed artifact bytes — digests are byte-strict. */
  artifactContents: { ci: Uint8Array; ciFail: Uint8Array; release: Uint8Array };
}

export interface ReferenceVectorResult {
  checked: number;
  failures: string[];
}

export interface SoftwareConformanceDeps {
  resolver: ActorResolver;
  signer: CommitmentSigner;
  contracts: SoftwareConformanceContracts;
  verifyReferenceVectors(): ReferenceVectorResult;
}

export type ConformanceStatus = "PASS" | "FAIL";

export interface ConformanceCriterion {
  id:
    | "workflow-definition-valid"
    | "process-step-contract"
    | "universal-refs-no-supply-chain"
    | "adapter-required-inputs"
    | "required-events-supported"
    | "invalid-inputs-no-acceptance"
    | "release-commitment-reproducible"
    | "reference-vectors-match";
  status: ConformanceStatus;
  evidence: Record<string, unknown>;
}

export interface SoftwareReleaseCommitmentSummary {
  commitmentId: string;
  artifactHash: string;
  evidenceRoot: string;
  policyHash: string;
  expectedPolicyHash: string;
  fromState: string;
  toState: string;
  verificationResult: "ACCEPTED";
  transitionPolicyRef: "software.release-gate/1";
}

export interface SoftwareLocalAnchorEvidence {
  anchorType: "local";
  status: "anchored";
  commitmentId: string;
  artifactHash: string;
  reference: string;
  memoId: string;
  recordedAt: string;
  txHash: string;
  blockNumber: string;
  mode: "mock-send-no-chain";
}

export interface SoftwareConformanceReport {
  schemaVersion: "software-conformance-report/1";
  synthetic: true;
  syntheticMarker: string;
  overall: ConformanceStatus;
  criteria: ConformanceCriterion[];
  releaseCommitment?: SoftwareReleaseCommitmentSummary;
  commitmentArtifact?: StateTransitionCommitment;
  localAnchor?: SoftwareLocalAnchorEvidence;
}
