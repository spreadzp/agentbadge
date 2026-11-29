/**
 * EPIC-267 / SLICE-267-03 — ShipmentReplayResponse → Explorer contract.
 * Thin transform ONLY: statuses/flags/economics copied verbatim —
 * never recomputed (G51). `environment` is a source-level constant
 * (the settlement chain), injected — canonical reads don't carry it.
 * Advisory flags pass through as names of true flags (G75); evidence
 * `uri`/content has no field in the contract (D-266-10).
 */

import type {
  ReplayHop,
  ShipmentReplayResponse,
} from "../econ-ledger/supply-chain/replay-types";
import type {
  ExplorerEnvironment,
  ExplorerEvidenceRef,
  ExplorerObligation,
  ExplorerParticipant,
  ExplorerProcessDetail,
  ExplorerStep,
  ExplorerTimelineEntry,
} from "./contract";

const FLAG_KEYS = [
  "tempViolation",
  "fakeSensor",
  "missingEvidence",
  "gpsAnomaly",
  "disputed",
  "counterpartyIssued",
] as const;

const flagsOf = (hop: ReplayHop): string[] | undefined => {
  const out = FLAG_KEYS.filter((k) => hop[k] === true);
  return out.length > 0 ? out : undefined;
};

const hopParticipants = (hop: ReplayHop): ExplorerParticipant[] => {
  const out: ExplorerParticipant[] = [
    { slot: "receiver", address: hop.receiver },
  ];
  for (const [slot, role] of Object.entries(hop.roles ?? {})) {
    if (!role) continue;
    out.push({ slot, address: role.address, type: role.type, label: role.label });
  }
  return out;
};

const hopEvidence = (hop: ReplayHop): ExplorerEvidenceRef[] | undefined => {
  const ev = (hop.evidence ?? []).map((e) => ({
    type: e.type,
    hash: e.hash,
    issuer: { type: e.issuer.type, label: e.issuer.label },
    issuerIsParty: e.issuerIsHopParty,
    issuerIsCounterparty: e.issuerIsCounterparty,
    /** NO uri — evidence content links are private (D-266-10), the
     *  contract has no field for them by construction. */
  }));
  return ev.length > 0 ? ev : undefined;
};

/** shipment → ExplorerProcessDetail (replay verbatim). */
export function shipmentToExplorer(
  replay: ShipmentReplayResponse,
  environment: ExplorerEnvironment,
): ExplorerProcessDetail {
  const sourceRef = { type: "shipment", id: replay.shipmentId };
  const steps: ExplorerStep[] = replay.hops.map((hop) => ({
    stepId: `hop:${hop.index}`,
    index: hop.index,
    kind: "hop",
    status: hop.status,
    // Canonical ref chain (D-266-39): step → its source process.
    sourceRef,
    participants: hopParticipants(hop),
    evidence: hopEvidence(hop),
    provenance: {
      rolesAssertedBy: hop.rolesAssertedBy,
      evidenceAssertedBy: hop.evidenceAssertedBy,
    },
    advisoryFlags: flagsOf(hop),
  }));
  const processFlags = [
    ...new Set(steps.flatMap((s) => s.advisoryFlags ?? [])),
  ];
  return {
    processId: replay.shipmentId,
    sourceRef,
    reality: "PHYSICAL",
    environment,
    operatingMode: "LIVE",
    domain: "SUPPLY_CHAIN",
    status: replay.status,
    trust: {
      reality: "PHYSICAL",
      environment,
      operatingMode: "LIVE",
      sourceRef,
      provenanceStatus: "ASSERTED",
      // No verdict axis on shipments — hop "verified" is handoff
      // acceptance, evidence is advisory (REPLAY_LIMITS verbatim);
      // dispute nuance rides advisoryFlags, not a verdict field.
      verificationStatus: "ADVISORY_ONLY",
    },
    timeline: replay.timeline.map(
      (t): ExplorerTimelineEntry => ({
        ordinal: t.seq,
        kind: t.kind,
        ts: t.ts,
        stepRef: t.hopIndex === undefined ? undefined : `hop:${t.hopIndex}`,
      }),
    ),
    steps,
    economics: {
      obligations: replay.hops.map(
        (hop): ExplorerObligation => ({
          id: `hop:${hop.index}`,
          amount: hop.amountUsdc,
          currency: "USDC",
          status: hop.status,
          txRefs: hop.txHash === undefined ? undefined : { settle: hop.txHash },
        }),
      ),
      outstanding: replay.aggregate.outstandingUsdc,
      metrics: {
        completedPct: replay.aggregate.completedPct,
        currentCustodian: replay.aggregate.currentCustodian ?? null,
      },
    },
    advisoryFlags: processFlags.length > 0 ? processFlags : undefined,
    limits: replay.limits,
  };
}
