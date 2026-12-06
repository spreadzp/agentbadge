/** SLICE-244-3 §10/A16/A17: canonical dispute openings and manual-ops
 *  resolution facts. A pre-payment disputeHop fail and post-payment verify
 *  fail share the canonical verdict slot; exactly one authoritative manual-ops
 *  resolution may close that dispute. Resolution never erases the verdict —
 *  it is a referenced override/exit record, and its absence never means
 *  quality confirmation. */
import type { CanonicalEventSnapshot } from "./provider";

export const DISPUTE_RESOLUTION_OUTCOMES = [
  "release_authorized",
  "reject_confirmed",
  "returned_to_evaluation",
] as const;
export type DisputeResolutionOutcome = (typeof DISPUTE_RESOLUTION_OUTCOMES)[number];

export interface DisputeResolutionFact {
  resolutionId: string;
  disputeId: string;
  hopIndex: number;
  outcome: DisputeResolutionOutcome;
}

export interface CoreDisputeFactOut {
  disputeId: string;
  subjectId: string;
  status: "active" | "resolved";
  resolutionRef?: string;
  disputeType: "canonical_verdict_fail";
  actor: "canonical-verdict";
}

export type DisputeFactsBuild =
  | { kind: "built"; disputeFacts: CoreDisputeFactOut[]; resolutionFacts: DisputeResolutionFact[] }
  | { kind: "retryable_abort"; reason: string }
  | { kind: "terminal_error"; reason: string };

const outcomeValid = (outcome: string): outcome is DisputeResolutionOutcome =>
  (DISPUTE_RESOLUTION_OUTCOMES as readonly string[]).includes(outcome);

export function buildDisputeFacts(args: {
  events: readonly CanonicalEventSnapshot[];
  hopIndex: number;
  subjectId: string;
}): DisputeFactsBuild {
  const ordered = [...args.events].sort((a, b) => a.eventSeq - b.eventSeq);
  const openings = ordered.filter(
    (event) => event.verdictSlot?.verdict === "fail" && event.verdictSlot.hopIndex === args.hopIndex,
  );
  const openingIds = new Set(openings.map((event) => `disp:${event.eventId}`));

  const slots = ordered
    .map((event) => event.resolutionSlot)
    .filter((slot): slot is NonNullable<typeof slot> => slot !== undefined && slot !== null)
    .filter((slot) => slot.hopIndex === args.hopIndex);
  for (const slot of slots) {
    if (!outcomeValid(slot.outcome)) {
      return {
        kind: "terminal_error",
        reason: `manual-ops resolution ${slot.resolutionId} has outcome outside the closed A17 enum`,
      };
    }
  }

  const byDispute = new Map<string, DisputeResolutionFact[]>();
  for (const slot of slots) {
    const fact: DisputeResolutionFact = {
      resolutionId: slot.resolutionId,
      disputeId: slot.disputeId,
      hopIndex: slot.hopIndex,
      outcome: slot.outcome as DisputeResolutionOutcome,
    };
    const list = byDispute.get(slot.disputeId) ?? [];
    list.push(fact);
    byDispute.set(slot.disputeId, list);
  }
  for (const [disputeId, facts] of byDispute) {
    if (!openingIds.has(disputeId)) {
      return {
        kind: "retryable_abort",
        reason: `manual-ops resolution ${facts[0]!.resolutionId} references non-visible dispute ${disputeId}`,
      };
    }
    if (facts.length !== 1) {
      return {
        kind: "terminal_error",
        reason: `dispute ${disputeId} has ${facts.length} manual-ops resolution facts — exactly one required`,
      };
    }
  }

  const disputeFacts = openings.map((event) => {
    const disputeId = `disp:${event.eventId}`;
    const resolution = byDispute.get(disputeId)?.[0];
    return {
      disputeId,
      subjectId: args.subjectId,
      status: resolution ? ("resolved" as const) : ("active" as const),
      ...(resolution ? { resolutionRef: resolution.resolutionId } : {}),
      disputeType: "canonical_verdict_fail" as const,
      actor: "canonical-verdict" as const,
    };
  });
  const resolutionFacts = [...byDispute.values()].flat().sort((a, b) => a.resolutionId.localeCompare(b.resolutionId));
  return { kind: "built", disputeFacts, resolutionFacts };
}
