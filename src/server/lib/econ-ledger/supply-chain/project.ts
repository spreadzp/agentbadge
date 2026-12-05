/** SLICE-214-5 (audit H-1/H-2): shipmentState moved out of state.ts
 *  (max-lines) and hardened — the projection now binds the plan to
 *  the canonical offer (seq 1, first wins) and only lifts state from
 *  canonical seq slots with in-plan indices and payloads bound to
 *  THIS shipmentId. A foreign writer's event can no longer rewrite
 *  receivers/jobIds, mint phantom hops, or turn an inconclusive
 *  verdict into "verified".
 *
 *  Residual: a foreign writer able to OCCUPY a canonical seq slot
 *  first is a ledger-ACL question (trusted-writer boundary) —
 *  tracked for the hardening epic, not this stub. */

import type { EconEventStored, EconLedgerStore } from "@agentbadge/database";
import {
  type EconomicEvent,
  HandoffPayloadSchema,
} from "@agentbadge/econ-events";
import { ADDRESS_RE, DECIMAL_USDC_RE, seqFor, SHIPMENT_SOURCE } from "./state";
import { readOfferQualityGate, type QualityGateTerms } from "./quality-gate-terms";
import { statusRank, type HopStatus } from "./types";
import { applyAdvisoryFlags, type AdvisoryShipmentHop } from "./advisory";

export type { AdvisoryShipmentHop };

export interface OfferHopPlan {
  hopIndex?: number;
  receiver?: string;
  amountUsdc?: string;
  jobId?: string;
}
export interface OfferTerms {
  shipmentId?: string;
  hops?: OfferHopPlan[];
  qualityGate?: unknown;
}

/** Derive hop states from the shipment's own event stream (SoT read).
 *  `opts.light` skips the roles/evidence lifts + advisory post-pass —
 *  guard paths never read claims (213-5, audit M-2). */
export async function shipmentState(
  ledger: EconLedgerStore,
  shipmentId: string,
  /** `opts.limit` caps the underlying stream read (216-3 audit M-7) —
   *  callers pass cap+1 and refuse when the row count exceeds the cap,
   *  so an over-long stream never pays a full projection/scan. */
  /** `opts.limit` caps the underlying stream read (216-3 audit M-7) —
   *  callers pass cap+1 and refuse when the row count exceeds the cap,
   *  so an over-long stream never pays a full projection/scan.
   *  `opts.beforeLedgerSeq` (267-04) bounds the read `seq < bound` —
   *  the explorer pins a watermark W and replays the state at W
   *  immune to concurrent appends (D-266-31). */
  opts?: { light?: boolean; limit?: number; beforeLedgerSeq?: bigint },
): Promise<{
  hops: AdvisoryShipmentHop[];
  events: EconomicEvent[];
  client?: string;
  qualityGate?: QualityGateTerms;
  qualityGateError?: string;
}> {
  const listOpts =
    opts?.limit !== undefined || opts?.beforeLedgerSeq !== undefined
      ? { limit: opts.limit, beforeLedgerSeq: opts.beforeLedgerSeq }
      : undefined;
  const rows = await ledger.listBySourceId(
    SHIPMENT_SOURCE,
    shipmentId,
    listOpts,
  );
  const events = rows.map((r: EconEventStored) => r.event);
  const hops = new Map<number, AdvisoryShipmentHop>();
  const light = opts?.light === true;

  // H-1 pass 1: bind the plan to the canonical offer only — seq 1,
  // first wins; a later work_offer cannot rewrite receivers/jobIds.
  let client: string | undefined;
  let qualityGate: QualityGateTerms | undefined;
  let qualityGateError: string | undefined;
  // 215-5 (audit M-2): the plan bound is MEMBERSHIP — the set of
  // declared hop indexes — not their count; a sparse plan like
  // [{hopIndex:5}] no longer admits canonical events for hop 0.
  const planIndexes = new Set<number>();
  const offer = events.find((e) => e.kind === "work_offer" && e.seq === 1);
  if (offer) {
    const rawTerms = (offer.payload as { terms?: OfferTerms } | null | undefined)?.terms;
    const terms =
      rawTerms !== null && typeof rawTerms === "object" ? rawTerms : undefined;
    // 215-5 (audit M-3): bind the client only when the offer's own
    // terms stay silent or name THIS shipment — a mismatched terms
    // block is a foreign offer, not our client.
    if (
      terms === undefined ||
      terms.shipmentId === undefined ||
      terms.shipmentId === shipmentId
    ) {
      client = offer.actor;
      const gateRead = readOfferQualityGate(terms);
      qualityGate = gateRead.qualityGate;
      qualityGateError = gateRead.qualityGateError;
      // 215-5 (audit H-1): guards — non-array hops and non-object
      // elements degrade to an empty plan, never a TypeError/500.
      if (terms !== undefined && Array.isArray(terms.hops)) {
        for (const h of terms.hops) {
          if (h === null || typeof h !== "object") continue;
          if (!Number.isInteger(h.hopIndex) || (h.hopIndex as number) < 0) continue;
          const idx = h.hopIndex as number;
          planIndexes.add(idx);
          const hop = hops.get(idx) ?? { hopIndex: idx, status: "offered" as HopStatus };
          // 216-3 (audit H-5): plan fields validate like the replay
          // read — a malformed receiver/amount stays unset so every
          // guard downstream fails closed instead of skipping the check.
          if (typeof h.receiver === "string" && ADDRESS_RE.test(h.receiver)) {
            hop.receiver = h.receiver;
          }
          if (typeof h.amountUsdc === "string" && DECIMAL_USDC_RE.test(h.amountUsdc)) {
            // 216-3 (audit M-4): plan-declared leg amount — settle
            // compares the requested pay against it before signing.
            hop.planAmountUsdc = h.amountUsdc;
          }
          if (typeof h.jobId === "string" && h.jobId.length > 0) hop.jobId = h.jobId;
          hops.set(idx, hop);
        }
      }
    }
  }

  // H-1 pass 2: per-hop legs — canonical seq + in-plan index +
  // payload bound to THIS shipmentId, or the event lifts nothing.
  for (const e of events) {
    if (e.kind === "handoff") {
      const parsed = HandoffPayloadSchema.safeParse(e.payload);
      if (!parsed.success) continue;
      const p = parsed.data;
      if (p.shipmentId !== shipmentId) continue;
      if (!planIndexes.has(p.hopIndex)) continue;
      if (e.seq !== seqFor(p.hopIndex, "handoff")) continue;
      const hop = hops.get(p.hopIndex) ?? { hopIndex: p.hopIndex, status: "offered" as HopStatus };
      if (statusRank(hop.status) < statusRank("handed_off")) hop.status = "handed_off";
      // First-event-wins claims (213-5 M-4/M-5): canonical seq is now
      // guaranteed by the gate above; clone, never alias; provenance kept.
      if (!light && p.roles && hop.roles === undefined) {
        hop.roles = structuredClone(p.roles);
        hop.rolesAssertedBy = e.actor;
      }
      if (!light && p.evidence && p.evidence.length > 0 && hop.evidence === undefined) {
        const parties = new Set([e.actor.toLowerCase(), (e.counterparty ?? "").toLowerCase()]);
        const counterparty = (e.counterparty ?? "").toLowerCase();
        hop.evidence = p.evidence.map((r) => ({
          ...structuredClone(r),
          // 216-3 (audit H-1): renamed issuerMatchesParty → issuerIsHopParty
          // — membership is a fact, not an endorsement; and the
          // counterparty (self-serving channel) gets its own marker.
          issuerIsHopParty: parties.has(r.issuer.address.toLowerCase()),
          issuerIsCounterparty: r.issuer.address.toLowerCase() === counterparty,
        }));
        hop.evidenceAssertedBy = e.actor;
      }
      hops.set(p.hopIndex, hop);
    } else if (e.kind === "pay" || e.kind === "verify") {
      // 215-5 (audit H-1): payload may be a null/primitive — treat
      // it as empty instead of dereferencing.
      const p =
        typeof e.payload === "object" && e.payload !== null
          ? (e.payload as {
            shipmentId?: string;
            hopIndex?: number;
            jobId?: string;
            outcome?: string;
          })
          : {};
      const idx = p.hopIndex;
      if (!Number.isInteger(idx) || (idx as number) < 0 || p.shipmentId !== shipmentId) continue;
      if (!planIndexes.has(idx as number)) continue;
      if (e.seq !== seqFor(idx as number, e.kind)) continue;
      const hop = hops.get(idx as number) ?? { hopIndex: idx as number, status: "offered" as HopStatus };
      // H-2: ONLY "pass" lifts to verified; "fail" is the receiver
      // dispute stub (D-214-4); inconclusive/unknown lift nothing.
      if (e.kind === "verify") {
        if (p.outcome === "fail") hop.disputed = true;
        else if (p.outcome === "pass" && statusRank(hop.status) < statusRank("verified")) {
          hop.status = "verified";
        }
      } else {
        if (statusRank(hop.status) < statusRank("paid")) hop.status = "paid";
        if (typeof p.jobId === "string" && p.jobId.length > 0) hop.jobId = p.jobId;
      }
      hops.set(idx as number, hop);
    }
  }
  if (!light) applyAdvisoryFlags(hops);
  return {
    hops: [...hops.values()].sort((a, b) => a.hopIndex - b.hopIndex),
    events,
    client,
    qualityGate,
    qualityGateError,
  };
}
