/** SLICE-246-1: stable typed error codes for policy-engine failure modes. */

export const POLICY_ERROR = {
  POLICY_NOT_FOUND: "policy_not_found",
  POLICY_EVAL_ERROR: "policy_eval_error",
  DELEGATION_CHAIN_BROKEN: "delegation_chain_broken",
  PROVIDER_MISSING: "provider_missing",
} as const;

export type PolicyErrorCode = (typeof POLICY_ERROR)[keyof typeof POLICY_ERROR];

export interface PolicyEngineErrorShape {
  code: PolicyErrorCode;
  message: string;
  policyId?: string;
  policyVersion?: string;
}

/** Small constructor kept dependency-free; later slices map these to DENY. */
export function policyError(
  code: PolicyErrorCode,
  message: string,
  policy?: { policyId?: string; policyVersion?: string },
): PolicyEngineErrorShape {
  return { code, message, ...policy };
}
