/**
 * Policy-engine env config types (EPIC-246, SLICE-246-1).
 * Separate file per env-section convention (*-types.ts).
 */

/** Present only when POLICY_ENGINE_ENABLED=true; absent → full bypass. */
export interface PolicyEngineEnvConfig {
  enabled: true;
}
