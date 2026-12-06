import { z } from "zod";
export declare class GateInputValidationError extends Error {
    readonly issues: string[];
    constructor(issues: string[]);
}
export declare class GatePolicyValidationError extends Error {
    constructor(message: string);
}
declare const VERIFICATION_KINDS: readonly ["integrity", "signature", "provenance", "schema", "methodology", "source_trust"];
declare const VERIFICATION_OUTCOMES: readonly ["verified", "failed", "unavailable", "not_checked"];
declare const ConstraintSchema: z.ZodObject<{
    constraintId: z.ZodString;
    dimension: z.ZodString;
    property: z.ZodString;
    unit: z.ZodString;
    min: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>;
    max: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>;
    methodology: z.ZodOptional<z.ZodString>;
    maxAgeMs: z.ZodOptional<z.ZodNumber>;
    requiredVerifications: z.ZodArray<z.ZodEnum<{
        integrity: "integrity";
        signature: "signature";
        provenance: "provenance";
        schema: "schema";
        methodology: "methodology";
        source_trust: "source_trust";
    }>>;
    onViolation: z.ZodEnum<{
        reject: "reject";
        dispute: "dispute";
        hold: "hold";
    }>;
}, z.core.$strict>;
declare const MeasurementSchema: z.ZodObject<{
    measurementId: z.ZodString;
    subjectId: z.ZodString;
    dimension: z.ZodString;
    property: z.ZodString;
    value: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
    unit: z.ZodString;
    method: z.ZodString;
    measuredAt: z.ZodString;
    source: z.ZodObject<{
        sourceId: z.ZodString;
        sourceClass: z.ZodString;
    }, z.core.$strict>;
    artifact: z.ZodOptional<z.ZodObject<{
        artifactRef: z.ZodString;
        contentDigest: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>>;
}, z.core.$strict>;
declare const VerificationFactSchema: z.ZodObject<{
    factId: z.ZodString;
    measurementId: z.ZodString;
    kind: z.ZodEnum<{
        integrity: "integrity";
        signature: "signature";
        provenance: "provenance";
        schema: "schema";
        methodology: "methodology";
        source_trust: "source_trust";
    }>;
    outcome: z.ZodEnum<{
        verified: "verified";
        failed: "failed";
        unavailable: "unavailable";
        not_checked: "not_checked";
    }>;
    verifierId: z.ZodOptional<z.ZodString>;
    detail: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
declare const DisputeFactSchema: z.ZodObject<{
    disputeId: z.ZodString;
    subjectId: z.ZodString;
    dimension: z.ZodOptional<z.ZodString>;
    status: z.ZodEnum<{
        active: "active";
        resolved: "resolved";
    }>;
    resolutionRef: z.ZodOptional<z.ZodString>;
    disputeType: z.ZodString;
    actor: z.ZodString;
}, z.core.$strict>;
export declare const UNRESOLVED_REASONS: readonly ["artifact_missing", "artifact_invalid", "artifact_digest_mismatch", "unsupported_schema", "methodology_mismatch", "resolution_incomplete"];
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];
declare const UnresolvedEvidenceItemSchema: z.ZodObject<{
    unresolvedId: z.ZodString;
    ingestRowId: z.ZodOptional<z.ZodString>;
    ingestSeq: z.ZodOptional<z.ZodString>;
    artifactRef: z.ZodOptional<z.ZodString>;
    contentDigest: z.ZodOptional<z.ZodString>;
    canonicalDeviceRef: z.ZodOptional<z.ZodString>;
    subjectAssetRef: z.ZodOptional<z.ZodString>;
    rowProperty: z.ZodOptional<z.ZodString>;
    reason: z.ZodEnum<{
        artifact_missing: "artifact_missing";
        artifact_invalid: "artifact_invalid";
        artifact_digest_mismatch: "artifact_digest_mismatch";
        unsupported_schema: "unsupported_schema";
        methodology_mismatch: "methodology_mismatch";
        resolution_incomplete: "resolution_incomplete";
    }>;
}, z.core.$strict>;
export type UnresolvedEvidenceItem = z.infer<typeof UnresolvedEvidenceItemSchema>;
export declare const GateInputSchema: z.ZodObject<{
    gateInputSchemaVersion: z.ZodLiteral<"1">;
    subject: z.ZodObject<{
        subjectType: z.ZodString;
        subjectId: z.ZodString;
        subjectVersion: z.ZodOptional<z.ZodString>;
        context: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
    }, z.core.$strict>;
    policy: z.ZodObject<{
        policyVersion: z.ZodString;
        rulesVersion: z.ZodString;
        constraints: z.ZodArray<z.ZodObject<{
            constraintId: z.ZodString;
            dimension: z.ZodString;
            property: z.ZodString;
            unit: z.ZodString;
            min: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>;
            max: z.ZodOptional<z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>>;
            methodology: z.ZodOptional<z.ZodString>;
            maxAgeMs: z.ZodOptional<z.ZodNumber>;
            requiredVerifications: z.ZodArray<z.ZodEnum<{
                integrity: "integrity";
                signature: "signature";
                provenance: "provenance";
                schema: "schema";
                methodology: "methodology";
                source_trust: "source_trust";
            }>>;
            onViolation: z.ZodEnum<{
                reject: "reject";
                dispute: "dispute";
                hold: "hold";
            }>;
        }, z.core.$strict>>;
        requiredDimensions: z.ZodArray<z.ZodString>;
    }, z.core.$strict>;
    evaluationAt: z.ZodString;
    measurements: z.ZodArray<z.ZodObject<{
        measurementId: z.ZodString;
        subjectId: z.ZodString;
        dimension: z.ZodString;
        property: z.ZodString;
        value: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>>;
        unit: z.ZodString;
        method: z.ZodString;
        measuredAt: z.ZodString;
        source: z.ZodObject<{
            sourceId: z.ZodString;
            sourceClass: z.ZodString;
        }, z.core.$strict>;
        artifact: z.ZodOptional<z.ZodObject<{
            artifactRef: z.ZodString;
            contentDigest: z.ZodOptional<z.ZodString>;
        }, z.core.$strict>>;
    }, z.core.$strict>>;
    verificationFacts: z.ZodArray<z.ZodObject<{
        factId: z.ZodString;
        measurementId: z.ZodString;
        kind: z.ZodEnum<{
            integrity: "integrity";
            signature: "signature";
            provenance: "provenance";
            schema: "schema";
            methodology: "methodology";
            source_trust: "source_trust";
        }>;
        outcome: z.ZodEnum<{
            verified: "verified";
            failed: "failed";
            unavailable: "unavailable";
            not_checked: "not_checked";
        }>;
        verifierId: z.ZodOptional<z.ZodString>;
        detail: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>>;
    disputeFacts: z.ZodArray<z.ZodObject<{
        disputeId: z.ZodString;
        subjectId: z.ZodString;
        dimension: z.ZodOptional<z.ZodString>;
        status: z.ZodEnum<{
            active: "active";
            resolved: "resolved";
        }>;
        resolutionRef: z.ZodOptional<z.ZodString>;
        disputeType: z.ZodString;
        actor: z.ZodString;
    }, z.core.$strict>>;
    unresolvedEvidence: z.ZodArray<z.ZodObject<{
        unresolvedId: z.ZodString;
        ingestRowId: z.ZodOptional<z.ZodString>;
        ingestSeq: z.ZodOptional<z.ZodString>;
        artifactRef: z.ZodOptional<z.ZodString>;
        contentDigest: z.ZodOptional<z.ZodString>;
        canonicalDeviceRef: z.ZodOptional<z.ZodString>;
        subjectAssetRef: z.ZodOptional<z.ZodString>;
        rowProperty: z.ZodOptional<z.ZodString>;
        reason: z.ZodEnum<{
            artifact_missing: "artifact_missing";
            artifact_invalid: "artifact_invalid";
            artifact_digest_mismatch: "artifact_digest_mismatch";
            unsupported_schema: "unsupported_schema";
            methodology_mismatch: "methodology_mismatch";
            resolution_incomplete: "resolution_incomplete";
        }>;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type GateInput = z.infer<typeof GateInputSchema>;
export type PolicyConstraint = z.infer<typeof ConstraintSchema>;
export type Measurement = z.infer<typeof MeasurementSchema>;
export type VerificationFact = z.infer<typeof VerificationFactSchema>;
export type DisputeFact = z.infer<typeof DisputeFactSchema>;
export type VerificationKind = (typeof VERIFICATION_KINDS)[number];
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];
export declare function normalizeGateInput(input: GateInput): {
    normalized: GateInput;
    duplicatesDropped: number;
};
export declare function parseGateInput(input: unknown): GateInput;
export declare function parseGateInputWithStats(input: unknown): {
    normalized: GateInput;
    duplicatesDropped: number;
};
export declare function validatePolicy(input: GateInput): void;
export {};
