import type { GateInput } from "./input";
export declare const GATE_COMMITMENT_DOMAIN_SEPARATOR = "agentbadge.gate";
export declare function canonicalizeGateInput(input: GateInput): string;
export declare function qualityGateCommitmentDigest(input: GateInput): string;
