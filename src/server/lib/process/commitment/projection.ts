/**
 * SLICE-237-6: StateTransitionProjection — rebuildable query fold
 * over stored StateTransitionCommitment artifacts + the 237-5 anchor
 * outbox (D-235-18; the AgentTrustEdge rule). The artifact store +
 * anchor records are the sources of truth — the projection holds
 * NOTHING absent from them, so a dropped table rebuilds bit-for-bit
 * (AC-2).
 *
 * Row identity = commitmentId (the Q5 content key): deterministic →
 * rebuild is byte-stable. createdAt = StoredCommitment.storedAt — the
 * only persisted creation timestamp (the sealed artifact carries
 * none). anchorStatus/txHash fold from anchor RECORDS at rebuild —
 * never from memory (slice Landmine); "none" = no anchor job was ever
 * enqueued, and verificationResult ≠ anchorStatus (an ACCEPTED
 * commitment is valid before anchoring — the anchor is strengthening).
 *
 * Backend: `getDatabase().stateTransitionProjections` — Postgres repo
 * when DATABASE_ENABLED, InMemory otherwise (D-143). The typed store
 * shipped in @agentbadge/database 0.6.65 (contract + migration landed
 * in deploy/database this slice).
 */
import type {
  StateTransitionProjectionRecord,
  StateTransitionProjectionStore,
  SubjectRef,
} from "@agentbadge/database";
import type {
  CommitmentAnchorRecord,
  CommitmentAnchorStore,
} from "./anchor-store";
import type { StateTransitionCommitment } from "./artifact";
import type { CommitmentStore } from "./store";
import { getDatabase } from "../../database";

export type { SubjectRef };
export type TransitionProjectionRow = StateTransitionProjectionRecord;
export type TransitionProjectionStore = StateTransitionProjectionStore;

/* -------------------------------- row fold ------------------------------- */

/** artifact + store metadata + anchor record → row. Pure: same inputs
 *  produce the same row, so rebuild is bit-stable by construction. */
export function projectionRowOf(
  artifact: StateTransitionCommitment,
  storedAt: string,
  anchor?: CommitmentAnchorRecord,
): TransitionProjectionRow {
  const subject = artifact.subjectAssetRef.externalReferences[0];
  if (!subject) {
    throw new Error(
      `artifact ${artifact.commitmentId.value}: subjectAssetRef has no externalReferences`,
    );
  }
  return {
    commitmentId: artifact.commitmentId.value,
    subjectNamespace: subject.namespace,
    subjectRefType: subject.referenceType,
    subjectValue: subject.value,
    fromState: artifact.fromState,
    toState: artifact.toState,
    commitmentHash: artifact.artifactHash.value,
    policyHash: artifact.policyHash.value,
    evidenceRoot: artifact.evidenceRoot.value,
    verificationResult: artifact.verificationResult,
    anchorStatus: anchor?.status ?? "none",
    txHash: anchor?.txHash ?? null,
    subjectAssetRef: artifact.subjectAssetRef,
    sourceEventRefs: artifact.causationEventRefs,
    createdAt: storedAt,
  };
}

/* --------------------------- live fold (projector) ------------------------ */

/** Creation-flow hooks: call `onCreated` after commitment put + anchor
 *  enqueue; wire `onAnchor` to the anchorer's onAnchored hook (the
 *  patch is generic — it covers any later anchor-status change). */
export function commitmentProjector(store: TransitionProjectionStore): {
  onCreated(
    artifact: StateTransitionCommitment,
    storedAt: string,
    anchor?: CommitmentAnchorRecord,
  ): Promise<void>;
  onAnchor(rec: CommitmentAnchorRecord): Promise<void>;
} {
  return {
    onCreated: (artifact, storedAt, anchor) =>
      store.upsert(projectionRowOf(artifact, storedAt, anchor)),
    onAnchor: (rec) =>
      store.patch(rec.commitmentId, {
        anchorStatus: rec.status,
        txHash: rec.txHash ?? null,
      }),
  };
}

/* --------------------------------- rebuild -------------------------------- */

/** Drop → rebuild → same content (AC-2): every row derives from SoT
 *  inputs. `replaceAll` = atomic wipe+insert (the package rebuild
 *  contract) — idempotent and stale-row-proof by construction. */
export async function rebuildTransitionProjection(deps: {
  commitments: CommitmentStore;
  anchors?: CommitmentAnchorStore;
  store: TransitionProjectionStore;
}): Promise<{ rebuilt: number }> {
  const stored = deps.commitments.list(Number.MAX_SAFE_INTEGER);
  await deps.store.replaceAll(
    stored.map((s) =>
      projectionRowOf(
        s.artifact,
        s.storedAt,
        deps.anchors?.get(s.artifact.commitmentId.value),
      ),
    ),
  );
  return { rebuilt: stored.length };
}

/* -------------------------------- singleton -------------------------------- */

let _store: TransitionProjectionStore | undefined;

/** DATABASE_ENABLED seam (D-143): the database handle carries the
 *  Postgres repo when enabled, InMemory otherwise — always non-null. */
export function getTransitionProjectionStore(): TransitionProjectionStore {
  if (!_store) _store = getDatabase().stateTransitionProjections;
  return _store;
}

/** Test hook — inject a backend or reset to force re-resolution. */
export function setTransitionProjectionStoreForTesting(
  store: TransitionProjectionStore | undefined,
): void {
  _store = store;
}
