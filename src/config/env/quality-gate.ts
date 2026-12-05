import type { QualityGateEnvConfig } from "./quality-gate-types";
import { booleanFlag } from "./validators";

export function loadQualityGate(): QualityGateEnvConfig | undefined {
  if (!booleanFlag("QUALITY_GATE_ENABLED")) return undefined;
  return { enabled: true };
}
