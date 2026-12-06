import { qualityGateCommitmentDigest } from "./canonicalize";
import { compareDecimalStrings } from "./decimal";
import {
  GateInput,
  Measurement,
  parseGateInputWithStats,
  PolicyConstraint,
  VerificationFact,
  VerificationOutcome,
} from "./input";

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

function msBetween(earlierIso: string, laterIso: string): number {
  return Date.parse(laterIso) - Date.parse(earlierIso);
}

/** μB dedup identity tuple: one artifact under multiple references or ids
 *  never inflates evidence independence. */
function dedupTuple(m: Measurement): string {
  const artifactKey = m.artifact?.contentDigest ?? m.artifact?.artifactRef ?? "";
  return [artifactKey, m.subjectId, m.property, m.measuredAt, m.source.sourceId].join("");
}

interface MeasurementAssessment {
  applicable: boolean;
  fresh: boolean;
  sufficientlyVerified: boolean;
  integrityVerified: boolean;
  violates: boolean;
  withinBounds: boolean;
  verificationOutcomes: Record<string, VerificationOutcome | undefined>;
}

/** H1 fix: order-independent resolution. Multiple facts for the same
 *  (measurement, kind) resolve conservatively — the worst outcome wins:
 *  failed > unavailable > not_checked > verified. Array ordering can never
 *  change the resolved outcome, so the action stays bound to the commitment. */
function resolveFactOutcome(
  facts: VerificationFact[],
  measurementId: string,
  kind: string,
): VerificationOutcome | undefined {
  const outcomes = facts
    .filter((f) => f.measurementId === measurementId && f.kind === kind)
    .map((f) => f.outcome);
  if (outcomes.length === 0) return undefined;
  if (outcomes.includes("failed")) return "failed";
  if (outcomes.includes("unavailable")) return "unavailable";
  if (outcomes.includes("not_checked")) return "not_checked";
  return "verified";
}

function assessMeasurement(
  m: Measurement,
  constraint: PolicyConstraint,
  facts: VerificationFact[],
  evaluationAt: string,
): MeasurementAssessment {
  const applicable =
    m.dimension === constraint.dimension &&
    m.property === constraint.property &&
    m.unit === constraint.unit &&
    (constraint.methodology === undefined || m.method === constraint.methodology);

  const fresh =
    constraint.maxAgeMs === undefined ||
    (msBetween(m.measuredAt, evaluationAt) >= 0 && msBetween(m.measuredAt, evaluationAt) <= constraint.maxAgeMs);

  const outcomes: Record<string, VerificationOutcome | undefined> = {};
  for (const kind of constraint.requiredVerifications) {
    outcomes[kind] = resolveFactOutcome(facts, m.measurementId, kind);
  }
  // Decision 8: without a content digest the artifact is never sufficiently
  // verified for automatic REJECT — evidence insufficiency, not violation.
  const hasContentDigest = m.artifact?.contentDigest !== undefined;
  // NEW-1 fix: artifact integrity verified is a universal core invariant for
  // ANY objective quality fact — violation or validity alike. It does not
  // depend on policy enumeration: untrusted evidence cannot prove anything
  // in either direction.
  const integrityOk = resolveFactOutcome(facts, m.measurementId, "integrity") === "verified";
  const sufficientlyVerified =
    applicable &&
    hasContentDigest &&
    integrityOk &&
    constraint.requiredVerifications.every((kind) => outcomes[kind] === "verified");

  const belowMin = constraint.min !== undefined && compareDecimalStrings(m.value, constraint.min) < 0;
  const aboveMax = constraint.max !== undefined && compareDecimalStrings(m.value, constraint.max) > 0;
  const violates = belowMin || aboveMax;

  // H2 fix: artifact integrity verified is a core invariant of violation
  // proof, independent of what the policy enumerates — a policy that omits
  // integrity can never yield automatic REJECT.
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

function worstVerification(outcomes: (VerificationOutcome | undefined)[]): VerificationFinding {
  if (outcomes.length === 0) return "not_checked";
  if (outcomes.some((o) => o === "failed")) return "failed";
  if (outcomes.some((o) => o === "unavailable")) return "unavailable";
  if (outcomes.some((o) => o === "not_checked" || o === undefined)) return "not_checked";
  return "verified";
}

export function evaluateGate(rawInput: unknown): GateEvaluation {
  // Dedup is part of normalization (parse stage), so the commitment digest
  // always covers the post-dedup form (μB/μC).
  const { normalized: input, duplicatesDropped } = parseGateInputWithStats(rawInput);
  const measurements = input.measurements;
  const facts = input.verificationFacts;

  const findings: DimensionFindings[] = [];
  const globalReasons = new Set<string>();
  const appliedConstraintIds = new Set<string>();

  let rejectEligible = false;
  let disputeViolation = false;
  let holdViolation = false;
  let unprovenViolationClaim = false;

  for (const dimension of input.policy.requiredDimensions) {
    const constraints = input.policy.constraints.filter((c) => c.dimension === dimension);
    const dimMeasurements = measurements.filter((m) => m.dimension === dimension);
    const reasonCodes: string[] = [];

    let qualityFinding: QualityFinding;
    const verificationFindings: VerificationFinding[] = [];
    let dimensionViolated = false;

    if (dimMeasurements.length === 0) {
      qualityFinding = "missing";
      reasonCodes.push("required_dimension_missing");
    } else {
      let sawInsufficient = false;
      let sawUnavailable = false;
      let sawNotChecked = false;
      let sawStale = false;
      // RELEASE requires EVERY constraint covered by at least one applicable,
      // fresh, sufficiently verified, in-bounds measurement — coverage by
      // "some measurement in the dimension" is not enough (review finding).
      const coveredConstraints = new Set<string>();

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
            if (outcomes.some((o) => o === "unavailable")) sawUnavailable = true;
            if (outcomes.some((o) => o === undefined || o === "not_checked")) sawNotChecked = true;
            if (outcomes.some((o) => o === "failed")) sawUnavailable = true;
            reasonCodes.push("verification_insufficient");
            // NEW-2: an applicable, fresh measurement that asserts violation
            // but cannot prove it never counts AS a violation (contract item
            // 2) — yet the unresolved claim itself blocks RELEASE: the gate
            // fails closed on money while the evidence state is unresolved.
            if (assessment.applicable && assessment.fresh && assessment.violates) {
              unprovenViolationClaim = true;
              reasonCodes.push("unproven_violation_claim");
            }
            continue;
          }

          // Sufficiently verified, applicable, fresh: objective quality fact.
          if (assessment.violates) {
            dimensionViolated = true;
            if (constraint.onViolation === "reject") {
              rejectEligible = true;
              reasonCodes.push("objective_violation_verified");
            } else if (constraint.onViolation === "dispute") {
              disputeViolation = true;
              reasonCodes.push("violation_dispute_policy");
            } else {
              holdViolation = true;
              reasonCodes.push("violation_hold_policy");
            }
          } else {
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
      } else if (allConstraintsCovered) {
        qualityFinding = "valid";
      } else if (sawUnavailable) {
        qualityFinding = "unavailable";
      } else if (sawNotChecked) {
        qualityFinding = "not_checked";
      } else if (sawStale) {
        qualityFinding = "unavailable";
      } else if (sawInsufficient) {
        qualityFinding = "missing";
      } else {
        qualityFinding = "unavailable";
      }
    }

    findings.push({
      dimension,
      qualityFinding,
      verificationFinding: worstVerification(
        verificationFindings.length > 0
          ? verificationFindings
          : dimMeasurements.length === 0
            ? []
            : [undefined],
      ),
      reasonCodes: [...new Set(reasonCodes)],
      measurementIds: dimMeasurements.map((m) => m.measurementId).sort(),
    });
  }

  // Dimension-level reason codes roll up into the global decision record.
  for (const f of findings) {
    for (const rc of f.reasonCodes) globalReasons.add(rc);
  }

  // Active dispute facts (decision 6): dispute_ack is never resolution, but
  // active dispute status routes the action into dispute handling.
  const activeDisputes = input.disputeFacts.filter((d) => d.status === "active");
  if (activeDisputes.length > 0) globalReasons.add("active_dispute");

  // Action matrix (precedence: REJECT → DISPUTED → HOLD → RELEASE).
  let action: GateAction;
  if (rejectEligible) {
    action = "REJECT";
  } else if (activeDisputes.length > 0 || disputeViolation) {
    action = "DISPUTED";
  } else if (
    holdViolation ||
    unprovenViolationClaim ||
    input.unresolvedEvidence.length > 0 ||
    findings.some((f) => f.qualityFinding !== "valid")
  ) {
    if (unprovenViolationClaim) globalReasons.add("unproven_violation_claim");
    if (input.unresolvedEvidence.length > 0) globalReasons.add("unresolved_evidence_present");
    action = "HOLD";
    for (const f of findings) {
      if (f.qualityFinding !== "valid" && f.reasonCodes.length === 0) {
        globalReasons.add("insufficient_valid_evidence");
      }
    }
  } else {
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
