/** SLICE-241-1: software-native input types for the direct-input adapter. */

export interface SoftwareSpecInput {
  /** Stable technical-specification identity in the fixture/domain. */
  id: string;
  digest?: string;
  digestAlgorithm?: string;
}

export interface SoftwareArtifactInput {
  name: string;
  digest: string;
  digestAlgorithm: string;
  uri?: string;
}

export interface SoftwareCommitInput {
  spec: SoftwareSpecInput;
  repo: string;
  sha: string;
  author: string;
  files: string[];
  branch?: string;
  message?: string;
  at?: string;
}

export interface SoftwareCiReportInput {
  spec: SoftwareSpecInput;
  commitSha: string;
  buildId: string;
  status: string;
  testsSummary: {
    total: number;
    passed: number;
    failed: number;
  };
  artifacts: SoftwareArtifactInput[];
  issuer: string;
  reportDigest: string;
  reportDigestAlgorithm: string;
  reportUri?: string;
  at?: string;
}

export interface SoftwareReviewInput {
  spec: SoftwareSpecInput;
  commitSha: string;
  buildId: string;
  reviewId: string;
  reviewer: string;
  verdict: string;
  diffDigest: string;
  diffDigestAlgorithm: string;
  /** Declared attestation metadata only; Phase 0 performs no crypto proof. */
  signature?: {
    scheme: string;
    value: string;
  };
  at?: string;
}

export interface SoftwareReleaseInput {
  spec: SoftwareSpecInput;
  commitSha: string;
  buildId: string;
  tag: string;
  digest: string;
  digestAlgorithm: string;
  artifacts: SoftwareArtifactInput[];
  issuer: string;
  manifestUri?: string;
  at?: string;
}
