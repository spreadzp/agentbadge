/** SLICE-244-3 §3: derive the evaluated hop custody window from canonical
 *  handoff events. Caller input never defines custody; pay is structurally
 *  ignored. Missing dependencies classify as retryable causal inconsistency,
 *  while monotonicity/input violations are terminal integrity errors. */
import {
  assertMonotonicBoundaries,
  custodyWindow,
  CustodyWindowError,
  type CustodyWindow,
  type HandoffBoundary,
} from "./custody-windows";
import type { CanonicalEventSnapshot } from "./provider";

export type CustodyDerivation =
  | { kind: "window"; window: CustodyWindow; handoffs: HandoffBoundary[] }
  | { kind: "missing_handoff"; hopIndex: number };

/** Canonical handoffs carry their hop index at the provider seam. Malformed
 *  hop-less handoff payloads are not canonical supply-chain events and are
 *  ignored here; the domain event reader is responsible for that validation. */
export function deriveHopCustodyWindow(args: {
  events: readonly CanonicalEventSnapshot[];
  hopIndex: number;
  evaluationAt: string;
}): CustodyDerivation {
  const handoffEvents = args.events
    .filter((event) => event.eventType === "handoff" && typeof event.hopIndex === "number")
    .sort((a, b) => a.eventSeq - b.eventSeq);
  const boundaries = handoffEvents.map((event) => ({
    eventSeq: event.eventSeq,
    serverAppendAt: event.serverAppendAt,
  }));
  assertMonotonicBoundaries(boundaries);

  const current = handoffEvents.find((event) => event.hopIndex === args.hopIndex);
  if (!current) return { kind: "missing_handoff", hopIndex: args.hopIndex };
  const next = handoffEvents.find((event) => event.hopIndex === args.hopIndex + 1);
  const toBoundary = (event: CanonicalEventSnapshot): HandoffBoundary => ({
    eventSeq: event.eventSeq,
    serverAppendAt: event.serverAppendAt,
  });
  return {
    kind: "window",
    handoffs: boundaries,
    window: custodyWindow({
      kind: next ? "completed" : "final",
      handoff: toBoundary(current),
      nextHandoff: next ? toBoundary(next) : undefined,
      evaluationAt: args.evaluationAt,
    }),
  };
}

export { CustodyWindowError };
