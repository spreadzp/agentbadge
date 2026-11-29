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
import { artifactIntegrityIssues } from "./integrity";
import type { CommitmentStore } from "./store";
import { getDatabase } from "../../database";
import { logger } from "@agentbadge/passport/logger";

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
    onAnchor: async (rec) => {
      try {
        await store.patch(rec.commitmentId, {
          anchorStatus: rec.status,
          txHash: rec.txHash ?? null,
        });
      } catch (e) {
        // 237-10 nit: the row may not exist yet (anchor confirmed before
        // the projector saw the create) — a missing row warns, never
        // breaks the outbox consumer hook.
        logger.warn("transition projection anchor patch failed", {
          commitmentId: rec.commitmentId,
          err: e instanceof Error ? e.message : String(e),
        });
      }
    },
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
  /** 237-10 F-3b: integrity gate on the fold — a tampered artifact is
   *  dropped (and reported), never projected. Supply expectedSigner +
   *  chainId for the signature leg; hash/id legs always run. */
  expectedSigner?: string;
  chainId?: number;
}): Promise<{ rebuilt: number; dropped?: string[] }> {
  const stored = deps.commitments.list(Number.MAX_SAFE_INTEGER);
  // M-9: one batch list instead of a get() per commitment.
  const anchorById = new Map(
    (deps.anchors?.list() ?? []).map((r) => [r.commitmentId, r]),
  );
  const rows: TransitionProjectionRow[] = [];
  const dropped: string[] = [];
  for (const s of stored) {
    try {
      // F-3b: the integrity gate rejects tampered artifacts before fold.
      const issues = artifactIntegrityIssues(s.artifact, {
        expectedSigner: deps.expectedSigner,
        chainId: deps.chainId,
      });
      if (issues.length > 0) throw new Error(issues.join("; "));
      // M-5: one poison artifact drops its own row, never the fold.
      rows.push(
        projectionRowOf(
          s.artifact,
          s.storedAt,
          anchorById.get(s.artifact.commitmentId.value),
        ),
      );
    } catch (e) {
      // N-5: the drop-report must not itself dereference the garbage
      // artifact — a schema-invalid row has no commitmentId to read.
      const cid = s.artifact?.commitmentId?.value ?? "<unknown>";
      dropped.push(cid);
      logger.warn("transition projection rebuild dropped artifact", {
        commitmentId: cid,
        err: e instanceof Error ? e.message : String(e),
      });
    }
  }
  await deps.store.replaceAll(rows);
  return {
    rebuilt: rows.length,
    ...(dropped.length ? { dropped } : {}),
  };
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
