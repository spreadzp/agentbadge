/**
 * SLICE-237-2: verification service contract side — ports, reason
 * codes, result shape (extracted for the max-lines bound; same split
 * as resolver/types.ts).
 *
 * Ports are narrow and read-only — verifyCandidate never touches
 * stores directly, and an absent/failed lookup fails CLOSED (a miss
 * reported through the reason codes, never fabricated presence).
 */
import type { EconomicEventLike } from "../adapters/types";
import type {
  CandidateEvidenceRef,
  SpecEventRef,
  TransitionCandidate,
} from "./candidate";
import type { DigestDescriptor } from "./digests";

/** This service's own version — stamps commitment.verifierVersion
 *  in 237-3 (NOT the verdict's verifierVersion, which is the EaaS
 *  signing domain's). */
export const VERIFIER_VERSION = "0.1.0";

/** Ledger event lookup keyed on the SpecEventRef — prod wires
 *  db.econLedger.getByKey(ref.id) + toEventLike; null = absent. */
export interface EventLookupPort {
  get(ref: SpecEventRef): Promise<EconomicEventLike | null>;
}

/** The only spec this lookup serves (adapters buildSourceEvent pins
 *  it) — a ref carrying another spec is a foreign pointer, not a
 *  different view of the same event (237-10 H-5). */
export const SERVED_EVENT_SPEC = "econ-events/1";

/** 237-10 H-3: event → process projection — the same seam reconcile
 *  already consumes (`projectionOf`). Lets verifyCandidate re-derive
 *  the ACCEPTING VERDICT from the causation events themselves instead
 *  of trusting the candidate's claimed transition. */
export interface VerdictProjectionPort {
  project(ev: EconomicEventLike): Promise<{
    interpretation: {
      domainData?: Record<string, unknown>;
      /** 237-10 F-1: subjectRefs[0] must equal candidate.subjectAssetRef —
       *  a verdict for subject A cannot attest subject B. */
      subjectRefs?: unknown[];
    };
  } | null>;
}

/** What the policy registry attests about a policyRef. */
export interface PolicyBinding {
  /** Machine-readable definition when the registry stores one —
   *  the recomputed digest must equal `policyHash` (tamper check). */
  definition?: unknown;
  /** Registry-attested policyHash (64-hex, optional 0x). */
  policyHash?: string;
}
export interface PolicyLookupPort {
  /** policyRef → binding; null = unknown ref (nothing to bind). */
  get(policyRef: string): Promise<PolicyBinding | null>;
}

/** Optional evidence-content fetch — v1 has no content store, so the
 *  hash check runs ONLY when the port actually returns bytes. */
export interface EvidenceBytesPort {
  get(ref: CandidateEvidenceRef): Promise<Uint8Array | null>;
}

/** domain → fromState → allowed toStates — v1 static table; a new
 *  domain/transition enters by code change, not config (Landmine). */
export type TransitionTable = Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
>;
export const DOMAIN_TRANSITIONS: TransitionTable = {
  "supply-chain": {
    "supply-chain.paid": ["supply-chain.verified"],
  },
};

/** Closed reason-code set (slice; EVIDENCE_MISMATCH per 2026-11-10
 *  review; NO_ACCEPTING_VERDICT per 237-10 audit H-3). */
export const VERIFICATION_REJECTION = {
  EVENT_REF_MISSING: "EVENT_REF_MISSING",
  ACTOR_UNRESOLVED: "ACTOR_UNRESOLVED",
  ASSET_UNRESOLVED: "ASSET_UNRESOLVED",
  EVIDENCE_MISSING: "EVIDENCE_MISSING",
  EVIDENCE_MISMATCH: "EVIDENCE_MISMATCH",
  POLICY_HASH_MISMATCH: "POLICY_HASH_MISMATCH",
  TRANSITION_NOT_ALLOWED: "TRANSITION_NOT_ALLOWED",
  NO_ACCEPTING_VERDICT: "NO_ACCEPTING_VERDICT",
} as const;
export type VerificationRejectionCode =
  (typeof VERIFICATION_REJECTION)[keyof typeof VERIFICATION_REJECTION];

export interface VerificationRejection {
  code: VerificationRejectionCode;
  message: string;
  field?: string;
}

export type VerificationResult =
  | {
      verdict: "ACCEPTED";
      candidate: TransitionCandidate;
      /** Verified binding for 237-3's commitment.policyHash. */
      policyHash: DigestDescriptor;
    }
  | {
      verdict: "REJECTED";
      candidate: TransitionCandidate;
      /** Every violation found, in check order — never a bare "no". */
      reasons: VerificationRejection[];
    };
