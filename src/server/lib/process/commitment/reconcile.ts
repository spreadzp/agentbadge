/**
 * SLICE-237-7: reconciliation — six-step replay proving stored
 * commitments never diverged from the event log (D-235-7, R3-4).
 * Read-only diagnostics: nothing is "fixed" — a fix is a compensating
 * commitment (slice landmine); runs manual/CI, never a daemon (v1).
 *
 * Steps per stored artifact: resolve causation events → re-project
 * them and find the accepting verify (outcome=pass ∧ potential) →
 * rebuild the candidate (hop refs + hop-payload evidence) → diff
 * state/subject/causation vs stored → re-run verifyCandidate (policy)
 * → recompute evidenceRoot → report. Mismatches are typed and
 * machine-readable (Json report, AC-4):
 *  - EVENT_REF_BROKEN — a causation ref does not resolve in the
 *    ledger (downstream steps still run on what DID resolve);
 *  - STATE_MISMATCH — replayed transition/subject/causation differs,
 *    or no accepting verify exists in the chain (incl. a rebuild
 *    rejection — the artifact asserts a transition the log cannot
 *    produce);
 *  - POLICY_MISMATCH — re-verification REJECTS, or ACCEPTED but the
 *    recomputed policyHash drifted from the stored digest;
 *  - EVIDENCE_ROOT_MISMATCH — recomputed hashes-of-hashes root ≠
 *    stored evidenceRoot.
 */
import { canonicalJson } from "../../eaas/verdict";
import type { AdapterRegistry } from "../adapters";
import type { EconomicEventLike } from "../adapters/types";
import type { ProcessEventProjection } from "../projections/types";
import type { ActorResolver } from "../resolver/actor-resolver";
import { buildCandidate } from "./candidate";
import type { SpecEventRef } from "./candidate";
import type { StateTransitionCommitment } from "./artifact";
import { evidenceRootOf } from "./artifact";
import { artifactIntegrityIssues } from "./integrity";
import { refMatchesEvent } from "./verification-checks";
import type { CommitmentStore } from "./store";
import type {
  EventLookupPort,
  EvidenceBytesPort,
  PolicyLookupPort,
} from "./verification-types";
import { verifyCandidate } from "./verification";

export const RECONCILE_MISMATCH = {
  STATE_MISMATCH: "STATE_MISMATCH",
  POLICY_MISMATCH: "POLICY_MISMATCH",
  EVIDENCE_ROOT_MISMATCH: "EVIDENCE_ROOT_MISMATCH",
  EVENT_REF_BROKEN: "EVENT_REF_BROKEN",
  /** 237-10 H-4: the stored artifact itself failed schema/hash/key/
   *  signature checks — tamper, not drift. */
  ARTIFACT_INTEGRITY: "ARTIFACT_INTEGRITY",
} as const;
export type ReconcileMismatchType =
  (typeof RECONCILE_MISMATCH)[keyof typeof RECONCILE_MISMATCH];

export interface ReconcileMismatch {
  type: ReconcileMismatchType;
  message: string;
  /** The causation ref that failed (EVENT_REF_BROKEN). */
  ref?: SpecEventRef;
  /** Artifact-claimed value vs replay-computed (drift checks). */
  expected?: unknown;
  actual?: unknown;
  /** Structured detail — per-field diffs, verify reasons, rejection. */
  details?: Record<string, unknown>;
}

/** Machine-readable per-commitment report (AC-4 — Json-clean). */
export interface ReconcileReport {
  commitmentId: string;
  ok: boolean;
  mismatches: ReconcileMismatch[];
}

export interface ReconcileDeps {
  events: EventLookupPort;
  adapters: Pick<AdapterRegistry, "project">;
  resolver: ActorResolver;
  policies: PolicyLookupPort;
  evidenceBytes?: EvidenceBytesPort;
  chainId?: number;
  /** Expected EIP-712 signer — enables the signature leg of the
   *  integrity step (H-4). Omit for hash/id-only. */
  expectedSigner?: string;
}

/** M-8: JSON-pair key — `${spec}#${id}` collides on # in either field. */
const keyOf = (r: SpecEventRef): string => JSON.stringify([r.spec, r.id]);
const eq = (a: SpecEventRef, b: SpecEventRef): boolean =>
  a.spec === b.spec && a.id === b.id;

/** Resolve one ref; a lookup THROW or a NON-MATCHING event counts as
 *  absent (fail-closed — an unanswerable lookup or a port answering a
 *  different event is a broken ref, not a fabricated presence, H-5). */
async function resolveRef(
  deps: ReconcileDeps,
  ref: SpecEventRef,
): Promise<EconomicEventLike | null> {
  try {
    const ev = await deps.events.get(ref);
    return ev !== null && refMatchesEvent(ref, ev) ? ev : null;
  } catch {
    return null;
  }
}

/** Re-project an event; a projection failure = not verdict-capable. */
async function projectionOf(
  deps: ReconcileDeps,
  ev: EconomicEventLike,
): Promise<ProcessEventProjection | undefined> {
  try {
    return await deps.adapters.project(ev);
  } catch {
    return undefined;
  }
}

export async function reconcileCommitment(
  artifact: StateTransitionCommitment,
  deps: ReconcileDeps,
): Promise<ReconcileReport> {
  const mismatches: ReconcileMismatch[] = [];
  const refs = artifact.causationEventRefs;

  // 0. artifact integrity (H-4): schema + recomputed hash + dedup key
  //    (+ signature when expectedSigner is supplied) — a tampered row
  //    reports, it does not replay as "honest".
  for (const issue of artifactIntegrityIssues(artifact, {
    expectedSigner: deps.expectedSigner,
    chainId: deps.chainId,
  })) {
    mismatches.push({
      type: RECONCILE_MISMATCH.ARTIFACT_INTEGRITY,
      message: issue,
    });
  }

  // 1. resolve every causation ref + settlement ref — absent or
  //    non-matching = EVENT_REF_BROKEN (settlement refs are now
  //    checked too — they are signed claims, not pass-throughs, M-3a;
  //    a ref in both lists reports once, F-14)
  const resolved = new Map<string, EconomicEventLike>();
  const reportedBroken = new Set<string>();
  const resolveInto = async (ref: SpecEventRef, what: string) => {
    const ev = await resolveRef(deps, ref);
    if (ev) resolved.set(keyOf(ref), ev);
    else if (!reportedBroken.has(keyOf(ref))) {
      reportedBroken.add(keyOf(ref));
      mismatches.push({
        type: RECONCILE_MISMATCH.EVENT_REF_BROKEN,
        ref,
        message: `${what} ${keyOf(ref)} not found in ledger`,
      });
    }
  };
  for (const ref of refs) await resolveInto(ref, "causation event");
  for (const ref of artifact.relatedSettlementRefs ?? []) {
    await resolveInto(ref, "settlement event");
  }

  // 2. the accepting verdict is the TRAILING causation ref — the slot
  //    buildCandidate appends it to (F-1/F-16: mid-list verdicts are
  //    not consulted; a pass+potential elsewhere cannot stand in).
  const verdictRef = refs.at(-1);
  const verdictEv = verdictRef && resolved.get(keyOf(verdictRef));
  const verdictProjection = verdictEv
    ? await projectionOf(deps, verdictEv)
    : undefined;
  const dd = verdictProjection?.interpretation.domainData;
  const accepting =
    dd?.outcome === "pass" && dd.commitmentPotential !== undefined;
  if (!verdictRef || !verdictProjection || !accepting) {
    mismatches.push({
      type: RECONCILE_MISMATCH.STATE_MISMATCH,
      message:
        "trailing causation ref is not an accepting verify event",
      expected: { verdictRef: refs.at(-1) },
      actual: accepting ? "not trailing" : null,
    });
    return { commitmentId: artifact.commitmentId.value, ok: false, mismatches };
  }

  // 3. rebuild the candidate: hop refs mirror buildCandidate's rule —
  //    the verdict drops ONLY from a trailing position (it arrives
  //    appended there); a verdict riding mid-list stays put so the
  //    reconstructed order equals the stored order (237-10 M-3b —
  //    filtering it out everywhere re-appended it LAST and produced
  //    false STATE_MISMATCH on honest artifacts).
  const hopRefs = refs.filter(
    (r, i) => !(i === refs.length - 1 && eq(r, verdictRef)),
  );
  const evidenceRefs = hopRefs.flatMap((r) => {
    const ev = resolved.get(keyOf(r));
    const evd = (ev?.payload as { evidence?: unknown } | undefined)
      ?.evidence;
    return Array.isArray(evd) ? evd : [];
  });
  const built = buildCandidate(verdictProjection, {
    hopEventRefs: hopRefs,
    evidenceRefs,
    relatedSettlementRefs: artifact.relatedSettlementRefs,
  });
  if (!built.ok) {
    mismatches.push({
      type: RECONCILE_MISMATCH.STATE_MISMATCH,
      message: `candidate rebuild rejected: ${built.rejection.code}`,
      details: { rejection: built.rejection },
    });
    return { commitmentId: artifact.commitmentId.value, ok: false, mismatches };
  }
  const c = built.candidate;

  // 4. state diff — the artifact's claimed transition vs the replayed one
  const stateDiff: Record<string, { expected: unknown; actual: unknown }> = {};
  if (c.fromState !== artifact.fromState) {
    stateDiff.fromState = { expected: artifact.fromState, actual: c.fromState };
  }
  if (c.toState !== artifact.toState) {
    stateDiff.toState = { expected: artifact.toState, actual: c.toState };
  }
  for (const [name, claimed, replayed] of [
    ["subjectAssetRef", artifact.subjectAssetRef, c.subjectAssetRef],
    ["causationEventRefs", artifact.causationEventRefs, c.causationEventRefs],
  ] as const) {
    if (canonicalJson(claimed) !== canonicalJson(replayed)) {
      stateDiff[name] = { expected: claimed, actual: replayed };
    }
  }
  if (Object.keys(stateDiff).length > 0) {
    mismatches.push({
      type: RECONCILE_MISMATCH.STATE_MISMATCH,
      message: "replayed transition differs from the stored artifact",
      details: stateDiff,
    });
  }

  // 5. re-run policy verification (the 237-2 service, same ports —
  //    verdicts derive through the same adapter projection, H-3)
  const verdict = await verifyCandidate(c, {
    events: deps.events,
    resolver: deps.resolver,
    policies: deps.policies,
    verdicts: { project: (ev) => deps.adapters.project(ev) },
    evidenceBytes: deps.evidenceBytes,
    chainId: deps.chainId,
  });
  if (verdict.verdict === "REJECTED") {
    mismatches.push({
      type: RECONCILE_MISMATCH.POLICY_MISMATCH,
      message: "re-verification rejected the replayed candidate",
      details: { reasons: verdict.reasons },
    });
  } else if (
    verdict.policyHash.value.toLowerCase() !==
    artifact.policyHash.value.toLowerCase()
  ) {
    mismatches.push({
      type: RECONCILE_MISMATCH.POLICY_MISMATCH,
      message: "policyHash drift vs stored artifact",
      expected: artifact.policyHash.value,
      actual: verdict.policyHash.value,
    });
  }

  // 6. evidenceRoot recompute (hashes-of-hashes over rebuilt evidence)
  const root = evidenceRootOf(c);
  if (
    root.value.toLowerCase() !== artifact.evidenceRoot.value.toLowerCase()
  ) {
    mismatches.push({
      type: RECONCILE_MISMATCH.EVIDENCE_ROOT_MISMATCH,
      message: "evidenceRoot drift vs stored artifact",
      expected: artifact.evidenceRoot.value,
      actual: root.value,
    });
  }

  return {
    commitmentId: artifact.commitmentId.value,
    ok: mismatches.length === 0,
    mismatches,
  };
}

/** Batch over the commitment store — manual/CI entry point (v1). */
export async function reconcileCommitments(
  commitments: CommitmentStore,
  deps: ReconcileDeps,
): Promise<ReconcileReport[]> {
  const reports: ReconcileReport[] = [];
  for (const s of commitments.list(Number.MAX_SAFE_INTEGER)) {
    reports.push(await reconcileCommitment(s.artifact, deps));
  }
  return reports;
}
