/**
 * SLICE-237-2: central verification service — the single decision
 * point candidate → ACCEPTED | REJECTED (D-235-28). Pure (slice AC):
 * reads through narrow ports, decides, returns — no writes, no clock,
 * no env. REJECTED carries structured reason codes; only ACCEPTED may
 * become a commitment artifact — it carries the verified policyHash.
 *
 * Checks (collect-all — every violation reported):
 *  1. every causationEventRef + relatedSettlementRef resolves —
 *     EVENT_REF_MISSING; the returned event must BE the addressed one
 *     (ref.id vs event key, ref.spec vs served spec — H-5)
 *  2. every actor slot re-resolves — ACTOR_UNRESOLVED; AND the PRIMARY
 *     subject ref (externalReferences[0]) is attested — ASSET_UNRESOLVED
 *     (M-4: a victim-first ref list can't ride a secondary attested ref)
 *  3. declared evidenceRefs ⊆ attested pairs — EVIDENCE_MISSING;
 *     content bytes → keccak256 = declared hash — EVIDENCE_MISMATCH;
 *     a fetch THROW fails closed (M-6)
 *  4. policyRef binding → verified policyHash — POLICY_HASH_MISMATCH
 *     (definition → recompute; hash-only → registry-attested v1 floor)
 *  5. fromState→toState in the domain's static table —
 *     TRANSITION_NOT_ALLOWED
 *  6. ≥1 causation event re-projects to an accepting verdict matching
 *     the candidate's transition + policyRef — NO_ACCEPTING_VERDICT
 *     (H-3: the verdict is re-derived, not trusted from the candidate)
 *
 * NOT duplicated (Landmine): the EaaS verdict's own work-quality
 * judgement — it happened upstream; this service verifies the
 * TRANSITION's admissibility, a different layer.
 */
import type { EconomicEventLike } from "../adapters/types";
import { actorSlots } from "../adapters/helpers";
import type { ActorResolver } from "../resolver/actor-resolver";
import type { SpecEventRef, TransitionCandidate } from "./candidate";
import {
  attestsAsset,
  checkAcceptingVerdict,
  checkEvidence,
  checkPolicy,
  checkTransition,
  eventKeyOf,
  portCall,
  refKeyOf,
  refMatchesEvent,
} from "./verification-checks";
import {
  DOMAIN_TRANSITIONS,
  VERIFICATION_REJECTION,
  type EventLookupPort,
  type EvidenceBytesPort,
  type PolicyLookupPort,
  type TransitionTable,
  type VerdictProjectionPort,
  type VerificationRejection,
  type VerificationResult,
} from "./verification-types";

export interface VerifyCandidateDeps {
  events: EventLookupPort;
  resolver: ActorResolver;
  policies: PolicyLookupPort;
  /** 237-10 H-3 (required): re-projects events to find the accepting
   *  verdict — same seam reconcile uses (adapters' projectionOf). */
  verdicts: VerdictProjectionPort;
  evidenceBytes?: EvidenceBytesPort;
  transitions?: TransitionTable;
  /** Resolve ctx forwarded to the 236-2 resolver. */
  chainId?: number;
  /** Port call ceiling — a hung port fails closed (M-6). */
  portTimeoutMs?: number;
  onWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

const DEFAULT_PORT_TIMEOUT_MS = 10_000;

export async function verifyCandidate(
  candidate: TransitionCandidate,
  deps: VerifyCandidateDeps,
): Promise<VerificationResult> {
  const reasons: VerificationRejection[] = [];
  const push = (r: VerificationRejection) => reasons.push(r);
  const timeoutMs = deps.portTimeoutMs ?? DEFAULT_PORT_TIMEOUT_MS;
  const warn = (msg: string, meta?: Record<string, unknown>) => {
    try {
      deps.onWarn?.(msg, meta);
    } catch {
      /* diagnostics never break verification */
    }
  };

  // 1. refs → loaded events (dedup by JSON-key, order kept). The
  //    returned event must match the ref's identity — a port answering
  //    a different event/spec counts as absent (H-5). F-1: two POOLS —
  //    causation events feed every semantic check below; settlement
  //    refs resolve for EXISTENCE only (a settlement is related, never
  //    the cause — it cannot supply the verdict, evidence, actors, or
  //    the subject attestation). F-14: a ref in both lists reports once.
  const causation = new Map<string, EconomicEventLike>();
  const reported = new Set<string>();
  const resolve = async (
    ref: SpecEventRef,
    field: string,
    pool: Map<string, EconomicEventLike>,
  ) => {
    const k = refKeyOf(ref);
    if (pool.has(k) || reported.has(k)) return;
    let ev: EconomicEventLike | null = null;
    try {
      ev = await portCall(deps.events.get(ref), "event lookup", timeoutMs);
    } catch (err) {
      warn("verifyCandidate: event lookup failed", {
        ref: k,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (ev === null) {
      reported.add(k);
      push({
        code: VERIFICATION_REJECTION.EVENT_REF_MISSING,
        field,
        message: `${k} — no such event in the ledger`,
      });
    } else if (!refMatchesEvent(ref, ev)) {
      reported.add(k);
      push({
        code: VERIFICATION_REJECTION.EVENT_REF_MISSING,
        field,
        message: `${k} — resolved event does not match the ref (spec/id)`,
      });
    } else {
      reported.add(k);
      pool.set(k, ev);
    }
  };
  for (const ref of candidate.causationEventRefs) {
    await resolve(ref, "causationEventRefs", causation);
  }
  const settlement = new Map<string, EconomicEventLike>();
  for (const [i, ref] of (candidate.relatedSettlementRefs ?? []).entries()) {
    await resolve(ref, `relatedSettlementRefs[${i}]`, settlement);
  }
  const events = [...causation.values()];

  // 2a. actors — the same slot set the adapter resolves; only RESOLVED
  // passes (binary). Failures dedup per (source, raw).
  const actorSeen = new Set<string>();
  for (const ev of events) {
    for (const slot of actorSlots(ev)) {
      let status = "UNRESOLVED";
      try {
        const res = await portCall(
          deps.resolver.resolveActor(ev.source, slot.raw, {
            chainId: deps.chainId,
          }),
          "actor resolver",
          timeoutMs,
        );
        status = res.status;
      } catch (err) {
        warn("verifyCandidate: resolver failed", {
          source: ev.source,
          rawActor: slot.raw,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      const k = `${ev.source}|${slot.raw}`;
      if (status !== "RESOLVED" && !actorSeen.has(k)) {
        actorSeen.add(k);
        push({
          code: VERIFICATION_REJECTION.ACTOR_UNRESOLVED,
          field: slot.field,
          message: `${slot.raw} (${ev.source}) → ${status}`,
        });
      }
    }
  }

  // 2b. subject asset — the PRIMARY reference (externalReferences[0])
  // must be attested by the causal chain (M-4 designated-primary rule).
  const primary = candidate.subjectAssetRef.externalReferences[0];
  const subjectAttested =
    primary !== undefined &&
    events.some((ev) => attestsAsset(ev, primary.value));
  if (!subjectAttested) {
    push({
      code: VERIFICATION_REJECTION.ASSET_UNRESOLVED,
      field: "subjectAssetRef",
      message: "no causation event attests the primary subject ref",
    });
  }

  // 2c. N-13: every NON-verdict causation event must attest the primary
  // subject — an unrelated resolvable ledger event can otherwise pad
  // the causation set, minting extra commitmentIds for the same
  // transition (and smuggling foreign evidence into checks).
  const verdictEventKey = candidate.causationEventRefs.at(-1)?.id;
  if (subjectAttested && primary !== undefined) {
    const unbound = events.filter(
      (ev) =>
        eventKeyOf(ev) !== verdictEventKey &&
        !attestsAsset(ev, primary.value),
    );
    if (unbound.length > 0) {
      push({
        code: VERIFICATION_REJECTION.ASSET_UNRESOLVED,
        field: "causationEventRefs",
        message: `${unbound.length} causation event(s) do not attest the primary subject ref`,
      });
    }
  }

  // 3–6 delegated to verification-checks.ts (same collect-all push).
  await checkEvidence(candidate, events, deps, push, warn);
  const policyHash = await checkPolicy(candidate, deps, push, warn);
  checkTransition(candidate, deps.transitions ?? DOMAIN_TRANSITIONS, push);
  await checkAcceptingVerdict(candidate, events, deps, push, warn);

  return reasons.length > 0
    ? { verdict: "REJECTED", candidate, reasons }
    : { verdict: "ACCEPTED", candidate, policyHash: policyHash! };
}
