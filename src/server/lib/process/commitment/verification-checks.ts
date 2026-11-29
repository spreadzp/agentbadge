/**
 * SLICE-237-10: verifyCandidate's check implementations — extracted
 * for the max-lines bound (same convention as verification-types.ts
 * splitting the contract side). verifyCandidate owns orchestration +
 * collect-all semantics; each helper pushes VerificationRejection
 * entries and returns whatever the ACCEPTED path needs.
 */
import { keccak256 } from "viem";
import type { EconomicEventLike } from "../adapters/types";
import type { SpecEventRef, TransitionCandidate } from "./candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
  type DigestDescriptor,
} from "./digests";
import {
  SERVED_EVENT_SPEC,
  VERIFICATION_REJECTION,
  type EvidenceBytesPort,
  type PolicyBinding,
  type PolicyLookupPort,
  type TransitionTable,
  type VerdictProjectionPort,
  type VerificationRejection,
} from "./verification-types";

const HASH64_RE = /^(0x)?[0-9a-fA-F]{64}$/;

/** 237-10 M-8: JSON-key — `${spec}#${id}` collides when # enters
 *  either field ({a#b,c} vs {a,b#c}). */
export const refKeyOf = (r: SpecEventRef) => JSON.stringify([r.spec, r.id]);

/** The event's own canonical key — what a ref.id must point at
 *  (buildSourceEvent rule: idempotencyKey ?? ev:source:sourceId:seq). */
export const eventKeyOf = (ev: EconomicEventLike) =>
  ev.idempotencyKey ?? `ev:${ev.source}:${ev.sourceId}:${ev.seq}`;

/** A ref resolves only to its OWN event under the served spec — a
 *  port answering a different event/spec is a miss (H-5). */
export const refMatchesEvent = (
  ref: SpecEventRef,
  ev: EconomicEventLike,
): boolean => ref.spec === SERVED_EVENT_SPEC && eventKeyOf(ev) === ref.id;

/** Payload fields that hold subject-position asset values. */
const SUBJECT_PAYLOAD_FIELDS = [
  "shipmentId",
  "deliverableHash",
  "taskRef",
] as const;
export const attestsAsset = (ev: EconomicEventLike, value: string): boolean =>
  ev.sourceId === value ||
  SUBJECT_PAYLOAD_FIELDS.some((f) => ev.payload?.[f] === value);

export type Warn = (msg: string, meta?: Record<string, unknown>) => void;
export type Push = (r: VerificationRejection) => void;

/** M-6: bound every port call — a hung port must fail closed, not
 *  stall the decision. Loser-side rejections stay handled. */
export const portCall = <T>(
  p: Promise<T>,
  what: string,
  timeoutMs: number,
): Promise<T> => {
  p.catch(() => {});
  return Promise.race([
    p,
    new Promise<T>((_, rej) =>
      setTimeout(() => rej(new Error(`${what} timed out`)), timeoutMs),
    ),
  ]);
};

/** Check 3: declared evidence ⊆ attested pairs + optional content. */
export async function checkEvidence(
  candidate: TransitionCandidate,
  events: EconomicEventLike[],
  deps: {
    evidenceBytes?: EvidenceBytesPort;
    portTimeoutMs?: number;
  },
  push: Push,
  warn: Warn,
): Promise<void> {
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
      push({
        code: VERIFICATION_REJECTION.EVIDENCE_MISSING,
        field: `evidenceRefs[${i}]`,
        message: `${ref.type}:${ref.hash} — not attested by causation events`,
      });
    }
  });
  if (!deps.evidenceBytes) return;
  for (const [i, ref] of candidate.evidenceRefs.entries()) {
    let bytes: Uint8Array | null = null;
    let fetchFailed = false;
    try {
      bytes = await portCall(
        deps.evidenceBytes.get(ref),
        "evidence fetch",
        deps.portTimeoutMs ?? 10_000,
      );
    } catch (err) {
      fetchFailed = true;
      warn("verifyCandidate: evidence fetch failed", {
        hash: ref.hash,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // M-6: a fetch ERROR is not a declared absence — fail closed.
    // (null bytes = the port has no content — attestation ⊆ stands;
    // that absence is the documented v1-trust decision.)
    if (fetchFailed) {
      push({
        code: VERIFICATION_REJECTION.EVIDENCE_MISSING,
        field: `evidenceRefs[${i}]`,
        message: `${ref.type}:${ref.hash} — content fetch failed`,
      });
    } else if (
      bytes !== null &&
      keccak256(bytes).toLowerCase() !== ref.hash.toLowerCase()
    ) {
      push({
        code: VERIFICATION_REJECTION.EVIDENCE_MISMATCH,
        field: `evidenceRefs[${i}]`,
        message: `declared ${ref.hash} ≠ keccak256(content bytes)`,
      });
    }
  }
}

/** Check 4: policyRef → binding → verified policyHash (ACCEPTED needs
 *  it). The definition-present path recomputes the digest; hash-only
 *  bindings stand registry-attested (v1 floor, D-235-19). */
export async function checkPolicy(
  candidate: TransitionCandidate,
  deps: {
    policies: PolicyLookupPort;
    portTimeoutMs?: number;
  },
  push: Push,
  warn: Warn,
): Promise<DigestDescriptor | undefined> {
  let binding: PolicyBinding | null = null;
  try {
    binding = await portCall(
      deps.policies.get(candidate.policyRef),
      "policy lookup",
      deps.portTimeoutMs ?? 10_000,
    );
  } catch (err) {
    warn("verifyCandidate: policy lookup failed", {
      policyRef: candidate.policyRef,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (binding === null) {
    push({
      code: VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
      field: "policyRef",
      message: `unknown policyRef "${candidate.policyRef}" — nothing to bind`,
    });
    return undefined;
  }
  if (binding.definition !== undefined) {
    const computed = portableDigest(
      DIGEST_DOMAIN_SEPARATORS.POLICY,
      binding.definition,
    );
    if (
      binding.policyHash !== undefined &&
      binding.policyHash.toLowerCase() !== computed.value
    ) {
      push({
        code: VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
        field: "policyRef",
        message: `declared policyHash ≠ recomputed ${computed.value}`,
      });
      return undefined;
    }
    return computed;
  }
  if (binding.policyHash !== undefined && HASH64_RE.test(binding.policyHash)) {
    const v = binding.policyHash.toLowerCase();
    return {
      canonicalization: "RFC8785",
      hashAlgorithm: "SHA-256",
      domainSeparator: DIGEST_DOMAIN_SEPARATORS.POLICY,
      value: v.startsWith("0x") ? v : `0x${v}`,
    };
  }
  push({
    code: VERIFICATION_REJECTION.POLICY_HASH_MISMATCH,
    field: "policyRef",
    message: "policy binding carries neither definition nor valid hash",
  });
  return undefined;
}

/** Check 5: static transition table (proto-safe lookup). */
export function checkTransition(
  candidate: TransitionCandidate,
  transitions: TransitionTable,
  push: Push,
): void {
  const domain = candidate.subjectAssetRef.domain;
  const allowed = Object.hasOwn(transitions, domain)
    ? transitions[domain]?.[candidate.fromState]
    : undefined;
  if (!allowed?.includes(candidate.toState)) {
    push({
      code: VERIFICATION_REJECTION.TRANSITION_NOT_ALLOWED,
      field: "toState",
      message:
        `${candidate.fromState} → ${candidate.toState} not in the ` +
        `${domain} transition table`,
    });
  }
}

/** Check 6 (H-3): at least one causation event re-projects to an
 *  accepting verdict whose commitmentPotential equals the candidate's
 *  claimed transition + policyRef. */
export async function checkAcceptingVerdict(
  candidate: TransitionCandidate,
  events: EconomicEventLike[],
  deps: {
    verdicts: VerdictProjectionPort;
    portTimeoutMs?: number;
  },
  push: Push,
  warn: Warn,
): Promise<void> {
  let accepting = false;
  for (const ev of events) {
    let potential: Record<string, unknown> | undefined;
    try {
      const p = await portCall(
        deps.verdicts.project(ev),
        "verdict project",
        deps.portTimeoutMs ?? 10_000,
      );
      const dd = p?.interpretation.domainData;
      if (dd?.outcome === "pass" && dd.commitmentPotential !== undefined) {
        potential = dd.commitmentPotential as Record<string, unknown>;
      }
    } catch (err) {
      warn("verifyCandidate: verdict project failed", {
        event: eventKeyOf(ev),
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (
      potential !== undefined &&
      potential.fromState === candidate.fromState &&
      potential.toState === candidate.toState &&
      potential.policyRef === candidate.policyRef
    ) {
      accepting = true;
      break;
    }
  }
  if (!accepting) {
    push({
      code: VERIFICATION_REJECTION.NO_ACCEPTING_VERDICT,
      field: "causationEventRefs",
      message:
        "no causation event projects an accepting verdict matching " +
        "the candidate transition + policyRef",
    });
  }
}
