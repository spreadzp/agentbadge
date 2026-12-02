/** Policy definition shape for the versioned code registry (D-246-Q2/Q10). */
import type { PartialDecision, PolicyEvalCtx } from "../types";

/**
 * Declared preload reads. They are metadata, not capabilities: policies still
 * receive only PolicyEvalCtx, while the engine can fail closed when a declared
 * provider is absent instead of letting a policy run on half-empty input.
 */
export interface PolicyDeclares {
  delegations?: boolean;
  spend?: boolean;
  consent?: boolean;
  escrow?: boolean;
}

/**
 * Pure sync policy. The type intentionally exposes no store, db, chain,
 * logger, clock, or async return channel; assembler owns all IO/preload.
 */
export interface PolicyDefinition {
  policyId: string;
  version: string;
  evaluate: (ctx: PolicyEvalCtx) => PartialDecision;
  declares: PolicyDeclares;
}

export interface PolicySummary {
  policyId: string;
  version: string;
  declares: PolicyDeclares;
}

export interface PolicyRegistryReader {
  getPolicy(policyId: string, version: string): PolicyDefinition | undefined;
}
