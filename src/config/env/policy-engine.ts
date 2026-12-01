/**
 * Policy-engine config section (EPIC-246, SLICE-246-1).
 * Optional — only loaded when POLICY_ENGINE_ENABLED=true.
 * off → full bypass: consumers treat absent config as default ALLOW.
 */

import type { PolicyEngineEnvConfig } from "./policy-engine-types";
import { booleanFlag } from "./validators";

export function loadPolicyEngine(): PolicyEngineEnvConfig | undefined {
  if (!booleanFlag("POLICY_ENGINE_ENABLED")) return undefined;
  return { enabled: true };
}
