import { qualityGateCommitmentDigest } from "./canonicalize";
import { compareDecimalStrings } from "./decimal";
import { parseGateInputWithStats, } from "./input";
function msBetween(earlierIso, laterIso) {
    return Date.parse(laterIso) - Date.parse(earlierIso);
}
function dedupTuple(m) {
    const artifactKey = m.artifact?.contentDigest ?? m.artifact?.artifactRef ?? "";
    return [artifactKey, m.subjectId, m.property, m.measuredAt, m.source.sourceId].join("");
}
function resolveFactOutcome(facts, measurementId, kind) {
    const outcomes = facts
        .filter((f) => f.measurementId === measurementId && f.kind === kind)
        .map((f) => f.outcome);
    if (outcomes.length === 0)
        return undefined;
    if (outcomes.includes("failed"))
        return "failed";
    if (outcomes.includes("unavailable"))
        return "unavailable";
    if (outcomes.includes("not_checked"))
        return "not_checked";
    return "verified";
}
function assessMeasurement(m, constraint, facts, evaluationAt) {
    const applicable = m.dimension === constraint.dimension &&
        m.property === constraint.property &&
        m.unit === constraint.unit &&
        (constraint.methodology === undefined || m.method === constraint.methodology);
    const fresh = constraint.maxAgeMs === undefined ||
        (msBetween(m.measuredAt, evaluationAt) >= 0 && msBetween(m.measuredAt, evaluationAt) <= constraint.maxAgeMs);
    const outcomes = {};
    for (const kind of constraint.requiredVerifications) {
        outcomes[kind] = resolveFactOutcome(facts, m.measurementId, kind);
    }
    const hasContentDigest = m.artifact?.contentDigest !== undefined;
    const integrityOk = resolveFactOutcome(facts, m.measurementId, "integrity") === "verified";
    const sufficientlyVerified = applicable &&
        hasContentDigest &&
        integrityOk &&
        constraint.requiredVerifications.every((kind) => outcomes[kind] === "verified");
    const belowMin = constraint.min !== undefined && compareDecimalStrings(m.value, constraint.min) < 0;
    const aboveMax = constraint.max !== undefined && compareDecimalStrings(m.value, constraint.max) > 0;
    const violates = belowMin || aboveMax;
    const integrityVerified = resolveFactOutcome(facts, m.measurementId, "integrity") === "verified";
    return {
        applicable,
        fresh,
        sufficientlyVerified: sufficientlyVerified && fresh,
        integrityVerified,
        violates,
        withinBounds: !violates,
        verificationOutcomes: outcomes,
    };
}
function worstVerification(outcomes) {
    if (outcomes.length === 0)
        return "not_checked";
    if (outcomes.some((o) => o === "failed"))
        return "failed";
    if (outcomes.some((o) => o === "unavailable"))
        return "unavailable";
    if (outcomes.some((o) => o === "not_checked" || o === undefined))
        return "not_checked";
    return "verified";
}
export function evaluateGate(rawInput) {
    const { normalized: input, duplicatesDropped } = parseGateInputWithStats(rawInput);
    const measurements = input.measurements;
    const facts = input.verificationFacts;
    const findings = [];
    const globalReasons = new Set();
    const appliedConstraintIds = new Set();
    let rejectEligible = false;
    let disputeViolation = false;
    let holdViolation = false;
    let unprovenViolationClaim = false;
    for (const dimension of input.policy.requiredDimensions) {
        const constraints = input.policy.constraints.filter((c) => c.dimension === dimension);
        const dimMeasurements = measurements.filter((m) => m.dimension === dimension);
        const reasonCodes = [];
        let qualityFinding;
        const verificationFindings = [];
        let dimensionViolated = false;
        if (dimMeasurements.length === 0) {
            qualityFinding = "missing";
            reasonCodes.push("required_dimension_missing");
        }
        else {
            let sawInsufficient = false;
            let sawUnavailable = false;
            let sawNotChecked = false;
            let sawStale = false;
            const coveredConstraints = new Set();
            for (const constraint of constraints) {
                appliedConstraintIds.add(constraint.constraintId);
                for (const m of dimMeasurements) {
                    const assessment = assessMeasurement(m, constraint, facts, input.evaluationAt);
                    verificationFindings.push(worstVerification(Object.values(assessment.verificationOutcomes)));
                    if (!assessment.applicable) {
                        sawInsufficient = true;
                        reasonCodes.push("measurement_not_applicable");
                        continue;
                    }
                    if (!assessment.fresh) {
                        sawStale = true;
                        sawInsufficient = true;
                        reasonCodes.push("measurement_stale");
                        continue;
                    }
                    if (!assessment.sufficientlyVerified) {
                        sawInsufficient = true;
                        const outcomes = Object.values(assessment.verificationOutcomes);
                        if (outcomes.some((o) => o === "unavailable"))
                            sawUnavailable = true;
                        if (outcomes.some((o) => o === undefined || o === "not_checked"))
                            sawNotChecked = true;
                        if (outcomes.some((o) => o === "failed"))
                            sawUnavailable = true;
                        reasonCodes.push("verification_insufficient");
                        if (assessment.applicable && assessment.fresh && assessment.violates) {
                            unprovenViolationClaim = true;
                            reasonCodes.push("unproven_violation_claim");
                        }
                        continue;
                    }
                    if (assessment.violates) {
                        dimensionViolated = true;
                        if (constraint.onViolation === "reject") {
                            rejectEligible = true;
                            reasonCodes.push("objective_violation_verified");
                        }
                        else if (constraint.onViolation === "dispute") {
                            disputeViolation = true;
                            reasonCodes.push("violation_dispute_policy");
                        }
                        else {
                            holdViolation = true;
                            reasonCodes.push("violation_hold_policy");
                        }
                    }
                    else {
                        coveredConstraints.add(constraint.constraintId);
                    }
                }
            }
            const allConstraintsCovered = constraints.every((c) => coveredConstraints.has(c.constraintId));
            if (!allConstraintsCovered) {
                sawInsufficient = true;
                reasonCodes.push("constraint_evidence_missing");
            }
            if (dimensionViolated) {
                qualityFinding = "violated";
            }
            else if (allConstraintsCovered) {
                qualityFinding = "valid";
            }
            else if (sawUnavailable) {
                qualityFinding = "unavailable";
            }
            else if (sawNotChecked) {
                qualityFinding = "not_checked";
            }
            else if (sawStale) {
                qualityFinding = "unavailable";
            }
            else if (sawInsufficient) {
                qualityFinding = "missing";
            }
            else {
                qualityFinding = "unavailable";
            }
        }
        findings.push({
            dimension,
            qualityFinding,
            verificationFinding: worstVerification(verificationFindings.length > 0
                ? verificationFindings
                : dimMeasurements.length === 0
                    ? []
                    : [undefined]),
            reasonCodes: [...new Set(reasonCodes)],
            measurementIds: dimMeasurements.map((m) => m.measurementId).sort(),
        });
    }
    for (const f of findings) {
        for (const rc of f.reasonCodes)
            globalReasons.add(rc);
    }
    const activeDisputes = input.disputeFacts.filter((d) => d.status === "active");
    if (activeDisputes.length > 0)
        globalReasons.add("active_dispute");
    let action;
    if (rejectEligible) {
        action = "REJECT";
    }
    else if (activeDisputes.length > 0 || disputeViolation) {
        action = "DISPUTED";
    }
    else if (holdViolation ||
        unprovenViolationClaim ||
        input.unresolvedEvidence.length > 0 ||
        findings.some((f) => f.qualityFinding !== "valid")) {
        if (unprovenViolationClaim)
            globalReasons.add("unproven_violation_claim");
        if (input.unresolvedEvidence.length > 0)
            globalReasons.add("unresolved_evidence_present");
        action = "HOLD";
        for (const f of findings) {
            if (f.qualityFinding !== "valid" && f.reasonCodes.length === 0) {
                globalReasons.add("insufficient_valid_evidence");
            }
        }
    }
    else {
        action = "RELEASE";
        globalReasons.add("all_dimensions_valid");
    }
    const digest = qualityGateCommitmentDigest(input);
    return {
        action,
        findings,
        reasonCodes: [...globalReasons].sort(),
        qualityGateCommitmentDigest: digest,
        decisionRecord: {
            evaluationAt: input.evaluationAt,
            subject: input.subject,
            policyVersion: input.policy.policyVersion,
            rulesVersion: input.policy.rulesVersion,
            appliedConstraintIds: [...appliedConstraintIds].sort(),
            reasonCodes: [...globalReasons].sort(),
            duplicateMeasurementsDropped: duplicatesDropped,
            unresolvedEvidenceIds: input.unresolvedEvidence.map((u) => u.unresolvedId).sort(),
        },
    };
}
