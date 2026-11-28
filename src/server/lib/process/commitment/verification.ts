/**
 * SLICE-237-2: central verification service — the single decision
 * point candidate → ACCEPTED | REJECTED (D-235-28). Pure (slice AC):
 * reads through narrow ports, decides, returns — no writes, no clock,
 * no env. REJECTED carries structured reason codes for verifier logs;
 * only ACCEPTED may become a commitment artifact (237-3) — it carries
 * the verified policyHash descriptor for createCommitment.
 *
 * Checks (slice order):
 *  1. every causationEventRef resolves to a ledger event —
 *     EVENT_REF_MISSING (a lookup outage fails CLOSED: miss + onWarn,
 *     never fabricated presence — the resolver convention)
 *  2. every actor slot of every loaded event re-resolves through the
 *     236-2 ActorResolver — ACTOR_UNRESOLVED (binary decision: only
 *     RESOLVED passes, AMBIGUOUS rejects as well); AND ≥1 subject
 *     externalReference is attested by the causal chain — ASSET_UNRESOLVED
 *  3. declared evidenceRefs ⊆ evidence attested in the causal events'
 *     payloads — EVIDENCE_MISSING; when the optional bytes port
 *     returns content, recomputed keccak256 must equal the declared
 *     hash — EVIDENCE_MISMATCH (review-added for 241-4 software cases)
 *  4. policyRef loads a policy binding: a stored definition → the
 *     recomputed `agentbadge.policy` digest must equal the declared
 *     hash; no definition → the registry-attested hash stands (v1
 *     floor — machine-readable Policy Definition is the Policy
 *     Engine phase, D-235-19). Unknown ref / hash-less binding →
 *     POLICY_HASH_MISMATCH
 *  5. fromState→toState is allowed for subjectAssetRef.domain in the
 *     v1 STATIC table — TRANSITION_NOT_ALLOWED (Landmine: a table,
 *     NOT a policy engine; rule interpretation is a later phase)
 *
 * NOT duplicated (Landmine): the EaaS verdict's own work-quality
 * judgement — it happened upstream; this service verifies the
 * TRANSITION's admissibility, a different layer.
 */
import { keccak256 } from "viem";
import type { EconomicEventLike } from "../adapters/types";
import { actorSlots } from "../adapters/helpers";
import type { ActorResolver } from "../resolver/actor-resolver";
import type { SpecEventRef, TransitionCandidate } from "./candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
  type DigestDescriptor,
} from "./digests";
import {
  DOMAIN_TRANSITIONS,
  VERIFICATION_REJECTION,
  type EventLookupPort,
  type EvidenceBytesPort,
  type PolicyBinding,
  type PolicyLookupPort,
  type TransitionTable,
  type VerificationRejection,
  type VerificationResult,
} from "./verification-types";

export interface VerifyCandidateDeps {
  events: EventLookupPort;
  resolver: ActorResolver;
  policies: PolicyLookupPort;
  evidenceBytes?: EvidenceBytesPort;
  transitions?: TransitionTable;
  /** Resolve ctx forwarded to the 236-2 resolver. */
  chainId?: number;
  onWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

const HASH64_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const refKeyOf = (r: SpecEventRef) => `${r.spec}#${r.id}`;
/** Payload fields that hold subject-position asset values (the causal
 *  chain attests the subject when one of them carries its ref value). */
const SUBJECT_PAYLOAD_FIELDS = [
  "shipmentId",
  "deliverableHash",
  "taskRef",
] as const;
const attestsAsset = (ev: EconomicEventLike, value: string): boolean =>
  ev.sourceId === value ||
  SUBJECT_PAYLOAD_FIELDS.some((f) => ev.payload?.[f] === value);

export async function verifyCandidate(
  candidate: TransitionCandidate,
  deps: VerifyCandidateDeps,
): Promise<VerificationResult> {
  const reasons: VerificationRejection[] = [];
  const transitions = deps.transitions ?? DOMAIN_TRANSITIONS;
  const warn = (msg: string, meta?: Record<string, unknown>) => {
    try {
      deps.onWarn?.(msg, meta);
    } catch {
      /* diagnostics never break verification */
    }
  };

  // 1. causation refs → loaded events (dedup by spec#id, order kept)
  const loaded = new Map<string, EconomicEventLike>();
  for (const ref of candidate.causationEventRefs) {
    const k = refKeyOf(ref);
    if (loaded.has(k)) continue;
    let ev: EconomicEventLike | null = null;
    try {
      ev = await deps.events.get(ref);
    } catch (err) {
      warn("verifyCandidate: event lookup failed", {
        ref: k,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (ev === null) {
      reasons.push({
        code: VERIFICATION_REJECTION.EVENT_REF_MISSING,
        field: "causationEventRefs",
        message: `${k} — no such event in the ledger`,
      });
    } else {
      loaded.set(k, ev);
    }
  }
  const events = [...loaded.values()];

  // 2a. actors — the same slot set the adapter resolves; only RESOLVED
  // passes (binary). Failures dedup per (source, raw).
  const actorSeen = new Set<string>();
  for (const ev of events) {
    for (const slot of actorSlots(ev)) {
      let status = "UNRESOLVED";
      try {
        const res = await deps.resolver.resolveActor(ev.source, slot.raw, {
          chainId: deps.chainId,
        });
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
        reasons.push({
          code: VERIFICATION_REJECTION.ACTOR_UNRESOLVED,
          field: slot.field,
          message: `${slot.raw} (${ev.source}) → ${status}`,
        });
      }
    }
  }

  // 2b. subject asset — ≥1 externalReference attested by the causal
  // chain (event sourceId or a subject-position payload field).
  const subjectAttested = candidate.subjectAssetRef.externalReferences.some(
    (ref) => events.some((ev) => attestsAsset(ev, ref.value)),
  );
  if (!subjectAttested) {
    reasons.push({
      code: VERIFICATION_REJECTION.ASSET_UNRESOLVED,
      field: "subjectAssetRef",
      message: "no causation event attests the subject asset",
    });
  }

  // 3. evidence — declared refs ⊆ (type,hash) pairs attested by the
  // causal events' evidence payloads.
  const attested = new Set<string>();
  for (const ev of events) {
    const list = ev.payload?.evidence;
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      if (e && typeof e === "object") {
        const t = (e as { type?: unknown }).type;
        const h = (e as { hash?: unknown }).hash;
        if (typeof t === "string" && typeof h === "string") {
          attested.add(`${t}|${h.toLowerCase()}`);
        }
      }
    }
  }
  candidate.evidenceRefs.forEach((ref, i) => {
    if (!attested.has(`${ref.type}|${ref.hash.toLowerCase()}`)) {
      reasons.push({
        code: VERIFICATION_REJECTION.EVIDENCE_MISSING,
        field: `evidenceRefs[${i}]`,
        message: `${ref.type}:${ref.hash} — not attested by causation events`,
      });
    }
  });
  if (deps.evidenceBytes) {
    for (const [i, ref] of candidate.evidenceRefs.entries()) {
      let bytes: Uint8Array | null = null;
      try {
        bytes = await deps.evidenceBytes.get(ref);
      } catch (err) {
        warn("verifyCandidate: evidence fetch failed", {
          hash: ref.hash,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (
        bytes !== null &&
        keccak256(bytes).toLowerCase() !== ref.hash.toLowerCase()
      ) {
        reasons.push({
          code: VERIFICATION_REJECTION.EVIDENCE_MISMATCH,
          field: `evidenceRefs[${i}]`,
          message: `declared ${ref.hash} ≠ keccak256(content bytes)`,
        });
      }
    }
  }

  // 4. policy binding by policyRef
  let policyHash: DigestDescriptor | undefined;
  let binding: PolicyBinding | null = null;
  try {
    binding = await deps.policies.get(candidate.policyRef);
  } catch (err) {
    warn("verifyCandidate: policy lookup failed", {
      policyRef: candidate.policyRef,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (binding === null) {
    reasons.push({
      code: VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
      field: "policyRef",
      message: `unknown policyRef "${candidate.policyRef}" — nothing to bind`,
    });
  } else if (binding.definition !== undefined) {
    const computed = portableDigest(
      DIGEST_DOMAIN_SEPARATORS.POLICY,
      binding.definition,
    );
    if (
      binding.policyHash !== undefined &&
      binding.policyHash.toLowerCase() !== computed.value
    ) {
      reasons.push({
        code: VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
        field: "policyRef",
        message: `declared policyHash ≠ recomputed ${computed.value}`,
      });
    } else {
      policyHash = computed;
    }
  } else if (
    binding.policyHash !== undefined &&
    HASH64_RE.test(binding.policyHash)
  ) {
    const v = binding.policyHash.toLowerCase();
    policyHash = {
      canonicalization: "RFC8785",
      hashAlgorithm: "SHA-256",
      domainSeparator: DIGEST_DOMAIN_SEPARATORS.POLICY,
      value: v.startsWith("0x") ? v : `0x${v}`,
    };
  } else {
    reasons.push({
      code: VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
      field: "policyRef",
      message: "policy binding carries neither definition nor valid hash",
    });
  }

  // 5. static transition table for the subject's domain
  const allowed =
    transitions[candidate.subjectAssetRef.domain]?.[candidate.fromState];
  if (!allowed?.includes(candidate.toState)) {
    reasons.push({
      code: VERIFICATION_REJECTION.TRANSITION_NOT_ALLOWED,
      field: "toState",
      message:
        `${candidate.fromState} → ${candidate.toState} not in the ` +
        `${candidate.subjectAssetRef.domain} transition table`,
    });
  }

  return reasons.length > 0
    ? { verdict: "REJECTED", candidate, reasons }
    : { verdict: "ACCEPTED", candidate, policyHash: policyHash! };
}
