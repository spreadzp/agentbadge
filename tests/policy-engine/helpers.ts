/** Shared fixtures for policy-engine contract tests. */
import type {
  ActorRef,
  ExecutionCommand,
  PolicyDecision,
  PolicyEvalCtx,
  PolicyReason,
  PolicyRef,
} from "../../src/server/lib/policy-engine";

export const POLICY_ACTOR: ActorRef = {
  type: "AI_AGENT",
  externalReferences: [
    {
      namespace: "eip155:5042002",
      referenceType: "wallet",
      value: `0x${"ab".repeat(20)}`,
    },
  ],
};

export const OWNER_ACTOR: ActorRef = {
  type: "HUMAN",
  externalReferences: [
    {
      namespace: "eip155:5042002",
      referenceType: "wallet",
      value: `0x${"cd".repeat(20)}`,
    },
  ],
};

export const POLICY_COMMAND: ExecutionCommand = {
  commandId: "0f1e2d3c-4b5a-6978-90ab-cdef01234567",
  processInstanceId: "proc-01JTEST",
  stepId: "handoff-hop-0",
  kind: "CompleteStep",
  payload: { shipmentId: "shp_1" },
  actorRef: POLICY_ACTOR,
  issuedAt: "2026-11-30T12:00:00.000Z",
};

export const POLICY_REF_A: PolicyRef = {
  policyId: "policy-a",
  version: "1.0.0",
  uri: "ipfs://policy-a",
  hash: `0x${"aa".repeat(32)}`,
};

export const POLICY_REF_B: PolicyRef = {
  policyId: "policy-b",
  version: "1.0.0",
  uri: "ipfs://policy-b",
  hash: `0x${"bb".repeat(32)}`,
};

export function baseEvalCtx(overrides: Partial<PolicyEvalCtx> = {}): PolicyEvalCtx {
  return {
    actor: POLICY_ACTOR,
    command: POLICY_COMMAND,
    stepId: POLICY_COMMAND.stepId,
    stepState: { status: "READY", facts: { attempt: 1 } },
    resolvedDelegations: [],
    spendCheck: null,
    consentResult: {
      kind: "ALLOW",
      reasonCode: "consent_stub",
      message: "consent placeholder until EPIC-249",
    },
    escrowState: null,
    ...overrides,
  };
}

export function reason(
  code: string,
  policyId = "test-policy",
  policyVersion = "1.0.0",
): PolicyReason {
  return {
    code,
    message: `reason ${code}`,
    policyId,
    policyVersion,
  };
}

export function allowDecision(
  code = "allowed",
  policyId = "test-policy",
): Extract<PolicyDecision, { kind: "ALLOW" }> {
  return {
    kind: "ALLOW",
    reasons: [reason(code, policyId)],
    obligations: [],
  };
}

export function denyDecision(
  code = "denied",
  policyId = "test-policy",
): Extract<PolicyDecision, { kind: "DENY" }> {
  return {
    kind: "DENY",
    reasons: [reason(code, policyId)],
  };
}
