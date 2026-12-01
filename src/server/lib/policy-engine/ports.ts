/**
 * SLICE-246-1: policy-engine seam contracts + standalone skeleton port.
 * The registry/evaluator arrive in 246-2; until then the only honest
 * decisions are explicit ALLOW bypass reasons — never silent success.
 */
import type {
  ActorRef,
  ConsentResult,
  DelegationScope,
  ExecutionCommand,
  PolicyDecision,
  PolicyEvalCtx,
  PolicyReason,
  ResolvedDelegation,
} from "./types";

/** Frozen contract for the future process-runtime seam (D-246-Q1). */
export interface PolicyPort {
  check(cmd: ExecutionCommand, ctx: PolicyEvalCtx): Promise<PolicyDecision> | PolicyDecision;
}

/** Generic Delegation resolver seam; implementation lands in SLICE-246-3. */
export interface DelegationPort {
  resolve(
    actor: ActorRef,
    scope: DelegationScope,
  ): Promise<ResolvedDelegation[]> | ResolvedDelegation[];
}

/** Consent seam placeholder; real implementation belongs to EPIC-249. */
export interface ConsentPort {
  check(actor: ActorRef, cmd: ExecutionCommand): Promise<ConsentResult> | ConsentResult;
}

const systemReason = (
  code: "policy_engine_disabled" | "no_policies",
  message: string,
): PolicyReason => ({
  code,
  message,
  policyId: "policy-engine",
  policyVersion: "1.0.0",
});

const allow = (
  code: "policy_engine_disabled" | "no_policies",
  message: string,
): PolicyDecision => ({
  kind: "ALLOW",
  reasons: [systemReason(code, message)],
  obligations: [],
});

export interface PolicyPortSkeletonOptions {
  /** POLICY_ENGINE_ENABLED resolution; default false = explicit bypass. */
  enabled?: boolean;
}

/**
 * Standalone skeleton. It intentionally has no registry dependency: an
 * enabled but empty engine allows with `no_policies`; a disabled engine
 * allows with `policy_engine_disabled` so audit output can distinguish
 * feature bypass from absence of matching policies.
 */
export function createPolicyPort(options: PolicyPortSkeletonOptions = {}): PolicyPort {
  const enabled = options.enabled ?? false;
  return {
    check: () =>
      enabled
        ? allow("no_policies", "no policies are registered for this step")
        : allow(
            "policy_engine_disabled",
            "POLICY_ENGINE_ENABLED is off; policy evaluation bypassed",
          ),
  };
}
