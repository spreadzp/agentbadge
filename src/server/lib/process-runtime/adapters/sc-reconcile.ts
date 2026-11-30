/**
 * SLICE-245-9 R2 (EPIC-245): ledger reconciliation for the
 * supply-chain adapter — split from sc-state.ts for the max-lines
 * limit (same module family; sc-state.ts re-exports the surface).
 *
 * reconciled — an effect that already committed resolves DONE
 * without re-calling the domain (R2 H-2), with attribution (R3
 * M-4/H-5) and bound plan shape (R4 M-8).
 */
import { statusRank } from "../../econ-ledger/supply-chain/types";
import { seqFor } from "../../econ-ledger/supply-chain/state";
import type { ExecutionOutcome } from "../ports";
import type { ScStepType, State } from "./sc-state";

export const reject = (
  reasonCode: string,
  message: string,
): ExecutionOutcome => ({
  status: "REJECTED",
  reasonCode,
  message: message.slice(0, 400),
});

export const SC_EFFECT_FOREIGN = "SC_EFFECT_FOREIGN";

const by = (
  state: State,
  kind: string,
  seq: number,
): { kind: string; seq: number; actor: string } | undefined =>
  state.events.find((e) => e.kind === kind && e.seq === seq);

/**
 * R2 H-2 + R3 M-4/H-5: reconcile against the ledger — an effect
 * that already committed resolves DONE without touching the domain
 * again. Attribution is REQUIRED: the marking event must be
 * authored by the CHECKED wallet (`actor`) — an advanced state
 * authored by someone else is foreign ground truth, and claiming
 * it as our effect would let a process piggyback on another
 * actor's commit. Foreign marks → REJECTED, never DONE, never a
 * blind domain re-call (which would double-commit on a mark we
 * misread as absent).
 */
export function reconciled(
  stepType: ScStepType,
  state: State | null,
  actor: string | undefined,
  hopIndex?: number,
  /** Bound hop count from the definition version (R4 M-8): a
   *  committed offer whose plan shape ≠ our bound shape is foreign
   *  ground truth even under our client — claiming it would adopt a
   *  plan this process never authorized. */
  expectedHopsCount?: number,
  /** Bound hop CONTENT from the offer payload (R5 nit): count alone
   *  can't distinguish a foreign plan of the same size — receivers
   *  and amounts must match positionally too. */
  expectedPlan?: readonly { receiver?: string; amountUsdc?: string }[],
): ExecutionOutcome | null {
  if (!state) return null;
  // R4 audit M-8: a ledger event with a missing/empty actor threw a
  // TypeError → terminal FAILED. An unattributed mark is fail-CLOSED
  // foreign ground truth — never our effect, never a blind re-call.
  const mine = (e?: { actor: string }): boolean =>
    actor !== undefined &&
    e !== undefined &&
    (e.actor ?? "").toLowerCase() === actor.toLowerCase();
  const hop =
    hopIndex === undefined
      ? undefined
      : state.hops.find((h) => h.hopIndex === hopIndex);
  switch (stepType) {
    case "supply-chain.offer":
      if (state.hops.length === 0) return null;
      // The committed plan must be OUR offer (R3 H-5): client is the
      // acting wallet — a plan under a different client is a foreign
      // offer squatting the shipmentId. Shape is also bound (R4 M-8):
      // a committed plan with a different hop count is foreign ground
      // truth even under our client.
      if (
        state.client === undefined ||
        state.client.toLowerCase() !== actor?.toLowerCase()
      ) {
        return reject(
          SC_EFFECT_FOREIGN,
          "shipment offer exists under a different client — refusing to claim or re-offer",
        );
      }
      if (
        expectedHopsCount !== undefined &&
        state.hops.length !== expectedHopsCount
      ) {
        return reject(
          SC_EFFECT_FOREIGN,
          `committed plan has ${state.hops.length} hops, bound shape expects ${expectedHopsCount} — foreign ground truth`,
        );
      }
      // R5 nit — content, not just count: a same-size plan with
      // different receivers/amounts is still foreign ground truth.
      if (expectedPlan !== undefined) {
        const bad = expectedPlan.findIndex((want, i) => {
          const got = state.hops[i];
          if (!got) return true;
          if (
            want.receiver !== undefined &&
            (got.receiver ?? "").toLowerCase() !== want.receiver.toLowerCase()
          ) {
            return true;
          }
          if (
            want.amountUsdc !== undefined &&
            got.planAmountUsdc !== undefined &&
            got.planAmountUsdc !== want.amountUsdc
          ) {
            return true;
          }
          return false;
        });
        if (bad >= 0) {
          return reject(
            SC_EFFECT_FOREIGN,
            `committed plan hop ${bad} differs from the offer's bound plan (receiver/amount) — foreign ground truth`,
          );
        }
      }
      return { status: "DONE", result: { reconciled: true, hops: state.hops.length } };
    case "supply-chain.accept": {
      const mark = by(state, "work_accept", seqFor(hopIndex!, "accept"));
      if (!mark) return null;
      return mine(mark)
        ? { status: "DONE", result: { reconciled: true, accepted: hopIndex } }
        : reject(SC_EFFECT_FOREIGN, `accept on hop ${hopIndex} was committed by another actor`);
    }
    case "supply-chain.handoff": {
      if (!(hop && statusRank(hop.status) >= statusRank("handed_off"))) return null;
      const mark = by(state, "handoff", seqFor(hopIndex!, "handoff"));
      return mine(mark)
        ? { status: "DONE", result: { reconciled: true, handedOff: hopIndex } }
        : reject(SC_EFFECT_FOREIGN, `handoff on hop ${hopIndex} was committed by another actor`);
    }
    case "supply-chain.settle": {
      if (!(hop && statusRank(hop.status) >= statusRank("paid"))) return null;
      const mark = by(state, "pay", seqFor(hopIndex!, "pay"));
      return mine(mark)
        ? { status: "DONE", result: { reconciled: true, settled: hopIndex } }
        : reject(SC_EFFECT_FOREIGN, `settle on hop ${hopIndex} was committed by another actor`);
    }
    case "supply-chain.verify": {
      if (!(hop && statusRank(hop.status) >= statusRank("verified"))) return null;
      const mark = by(state, "verify", seqFor(hopIndex!, "verify"));
      return mine(mark)
        ? { status: "DONE", result: { reconciled: true, verified: hopIndex } }
        : reject(SC_EFFECT_FOREIGN, `verify on hop ${hopIndex} was committed by another actor`);
    }
  }
}
