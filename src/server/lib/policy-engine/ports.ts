/**
 * SLICE-246-1/246-2: policy-engine seam contracts + port factory.
 * Disabled mode remains an explicit ALLOW bypass; enabled mode constructs
 * the standalone 246-2 evaluator. No silent success in either mode.
 */
import { PolicyEngine, type PolicyEngineDeps } from "./engine";
import type {
  ActorRef,
  ConsentResult,
  DelegationScope,
  EscrowState,
  ExecutionCommand,
  PolicyDecision,
  PolicyEvalCtx,
  PolicyReason,
  PolicyStepState,
  ResolvedDelegation,
  SpendCheckResult,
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

/** Pure-core spend checker seam; real implementation lands in SLICE-246-5. */
export interface SpendCheckPort {
  check(cmd: ExecutionCommand, actor: ActorRef): Promise<SpendCheckResult> | SpendCheckResult;
}

/** Escrow snapshot reader seam; domain implementation is supplied by wiring. */
export interface EscrowStatePort {
  read(
    cmd: ExecutionCommand,
    stepState: PolicyStepState | null,
  ): Promise<EscrowState | null> | EscrowState | null;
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

export interface PolicyPortSkeletonOptions extends PolicyEngineDeps {
  /** POLICY_ENGINE_ENABLED resolution; default false = explicit bypass. */
  enabled?: boolean;
}

/**
 * Standalone factory. An enabled engine evaluates refs through the code
 * registry (empty refs allow with `no_policies`); a disabled engine allows
 * with `policy_engine_disabled` so audit output can distinguish feature
 * bypass from absence of matching policies.
 */
export function createPolicyPort(options: PolicyPortSkeletonOptions = {}): PolicyPort {
  const enabled = options.enabled ?? false;
  if (enabled) return new PolicyEngine(options);
  return {
    check: () =>
      allow("policy_engine_disabled", "POLICY_ENGINE_ENABLED is off; policy evaluation bypassed"),
  };
}
