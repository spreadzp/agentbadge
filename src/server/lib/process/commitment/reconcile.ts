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
}

const keyOf = (r: SpecEventRef): string => `${r.spec}#${r.id}`;
const eq = (a: SpecEventRef, b: SpecEventRef): boolean =>
  a.spec === b.spec && a.id === b.id;

/** Resolve one ref; a lookup THROW counts as absent (fail-closed —
 *  an unanswerable lookup is a broken ref, not a fabricated event). */
async function resolveRef(
  deps: ReconcileDeps,
  ref: SpecEventRef,
): Promise<EconomicEventLike | null> {
  try {
    return await deps.events.get(ref);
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

  // 1. resolve every causation ref — absent = EVENT_REF_BROKEN
  const resolved = new Map<string, EconomicEventLike>();
  for (const ref of refs) {
    const ev = await resolveRef(deps, ref);
    if (ev) resolved.set(keyOf(ref), ev);
    else {
      mismatches.push({
        type: RECONCILE_MISMATCH.EVENT_REF_BROKEN,
        ref,
        message: `causation event ${keyOf(ref)} not found in ledger`,
      });
    }
  }

  // 2. find the accepting verify event among the resolved ones —
  //    outcome=pass ∧ commitmentPotential (canonical position = last).
  let verdictRef: SpecEventRef | undefined;
  let verdictProjection: ProcessEventProjection | undefined;
  for (const ref of refs) {
    const ev = resolved.get(keyOf(ref));
    if (!ev) continue;
    const p = await projectionOf(deps, ev);
    const dd = p?.interpretation.domainData;
    if (p && dd?.outcome === "pass" && dd.commitmentPotential !== undefined) {
      verdictRef = ref;
      verdictProjection = p;
    }
  }
  if (!verdictRef || !verdictProjection) {
    mismatches.push({
      type: RECONCILE_MISMATCH.STATE_MISMATCH,
      message: "no accepting verify event found among causation refs",
      expected: { verdictRef: refs.at(-1) },
      actual: null,
    });
    return { commitmentId: artifact.commitmentId.value, ok: false, mismatches };
  }

  // 3. rebuild the candidate: hop refs = stored minus the verdict (in
  //    stored order); evidence = hop events' payload.evidence in order
  //    (the 237-1 assembly rule mirrored for replay).
  const hopRefs = refs.filter((r) => !eq(r, verdictRef));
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

  // 5. re-run policy verification (the 237-2 service, same ports)
  const verdict = await verifyCandidate(c, {
    events: deps.events,
    resolver: deps.resolver,
    policies: deps.policies,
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
