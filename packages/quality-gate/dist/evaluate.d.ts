import { GateInput } from "./input";
export type GateAction = "RELEASE" | "HOLD" | "DISPUTED" | "REJECT";
export type QualityFinding = "valid" | "violated" | "missing" | "unavailable" | "not_checked";
export type VerificationFinding = "verified" | "failed" | "unavailable" | "not_checked";
export interface DimensionFindings {
    dimension: string;
    qualityFinding: QualityFinding;
    verificationFinding: VerificationFinding;
    reasonCodes: string[];
    measurementIds: string[];
}
export interface DecisionRecord {
    evaluationAt: string;
    subject: GateInput["subject"];
    policyVersion: string;
    rulesVersion: string;
    appliedConstraintIds: string[];
    reasonCodes: string[];
    duplicateMeasurementsDropped: number;
    unresolvedEvidenceIds: string[];
}
export interface GateEvaluation {
    action: GateAction;
    findings: DimensionFindings[];
    reasonCodes: string[];
    qualityGateCommitmentDigest: string;
    decisionRecord: DecisionRecord;
}
export declare function evaluateGate(rawInput: unknown): GateEvaluation;
