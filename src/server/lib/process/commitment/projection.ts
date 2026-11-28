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
 * Backends: memory (default — a rebuildable fold gains nothing from a
 * file backend) + db when the shipped @agentbadge/database exposes
 * the table. The db impl rides the prisma-8 accessor shape
 * (Model.upsert / where().update / orderBy — the same surface
 * EaasAnchorRepository uses) behind a narrow port; the contract +
 * additive migration landed in deploy/database this slice and the
 * typed repo ships with the next package version (dist-only
 * consumption).
 */
import type {
  CommitmentAnchorRecord,
  CommitmentAnchorStatus,
  CommitmentAnchorStore,
} from "./anchor-store";
import type { StateTransitionCommitment } from "./artifact";
import type { CommitmentStore } from "./store";
import { getDatabase } from "../../database";

export interface SubjectRef {
  namespace: string;
  referenceType: string;
  value: string;
}

export interface TransitionProjectionRow {
  /** commitmentId.value — the Q5 content key; row id IS the dedup id. */
  commitmentId: string;
  subjectNamespace: string;
  subjectRefType: string;
  subjectValue: string;
  fromState: string;
  toState: string;
  /** artifactHash.value — keccak256 of the sealed artifact. */
  commitmentHash: string;
  /** policyHash.value — verified policy digest (sha256). */
  policyHash: string;
  /** evidenceRoot.value — sha256 root of the causation evidence set. */
  evidenceRoot: string;
  verificationResult: string;
  anchorStatus: CommitmentAnchorStatus | "none";
  txHash?: string;
  /** Full AssetRef — queries use the denormalized triple (Json). */
  subjectAssetRef: unknown;
  /** causationEventRefs verbatim (SpecEventRef[]). */
  sourceEventRefs: unknown;
  /** StoredCommitment.storedAt — supplied, never defaulted. */
  createdAt: string;
}

export interface TransitionProjectionStore {
  name: "db" | "memory";
  /** Idempotent — same commitmentId overwrites (rebuild-safe). */
  upsert(row: TransitionProjectionRow): Promise<void>;
  patch(
    commitmentId: string,
    patch: Partial<TransitionProjectionRow>,
  ): Promise<void>;
  get(commitmentId: string): Promise<TransitionProjectionRow | undefined>;
  /** Oldest first — the asset history (AC-3). */
  listBySubject(subject: SubjectRef): Promise<TransitionProjectionRow[]>;
  /** Oldest first, all rows. */
  list(): Promise<TransitionProjectionRow[]>;
}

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
    ...(anchor?.txHash ? { txHash: anchor.txHash } : {}),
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
        ...(rec.txHash ? { txHash: rec.txHash } : {}),
      }),
  };
}

/* --------------------------------- rebuild -------------------------------- */

/** Drop → rebuild → same content (AC-2): every row derives from SoT
 *  inputs, and artifacts are never deleted (immutable) so upsert-all
 *  is complete — no stale-row pass. Idempotent: a second rebuild is a
 *  byte-identical rewrite. */
export async function rebuildTransitionProjection(deps: {
  commitments: CommitmentStore;
  anchors?: CommitmentAnchorStore;
  store: TransitionProjectionStore;
}): Promise<{ rebuilt: number }> {
  const stored = deps.commitments.list(Number.MAX_SAFE_INTEGER);
  for (const s of stored) {
    const anchor = deps.anchors?.get(s.artifact.commitmentId.value);
    await deps.store.upsert(
      projectionRowOf(s.artifact, s.storedAt, anchor),
    );
  }
  return { rebuilt: stored.length };
}

/* ---------------------------------- memory -------------------------------- */

function bySubjectAsc(
  rows: TransitionProjectionRow[],
  s: SubjectRef,
): TransitionProjectionRow[] {
  return rows
    .filter(
      (r) =>
        r.subjectNamespace === s.namespace &&
        r.subjectRefType === s.referenceType &&
        r.subjectValue === s.value,
    )
    .sort((a, b) =>
      a.createdAt === b.createdAt
        ? a.commitmentId.localeCompare(b.commitmentId)
        : a.createdAt.localeCompare(b.createdAt),
    );
}

export function createMemoryTransitionProjectionStore(): TransitionProjectionStore {
  const rows = new Map<string, TransitionProjectionRow>();
  return {
    name: "memory",
    upsert: async (row) => {
      rows.set(row.commitmentId, { ...row });
    },
    patch: async (commitmentId, patch) => {
      const cur = rows.get(commitmentId);
      if (cur) rows.set(commitmentId, { ...cur, ...patch });
    },
    get: async (commitmentId) => rows.get(commitmentId),
    listBySubject: async (s) =>
      bySubjectAsc([...rows.values()], s).map((r) => ({ ...r })),
    list: async () =>
      [...rows.values()]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((r) => ({ ...r })),
  };
}

/* ------------------------------- db (prisma-8) ----------------------------- */

/** Narrow port over the prisma-8 accessor — same surface
 *  EaasAnchorRepository consumes (upsert/where().first|all|update,
 *  orderBy(sel).all). The mock in tests and the real
 *  `db.orm.public.StateTransitionProjection` both fit it. */
export interface TransitionProjectionAccessor {
  upsert(args: {
    create: Record<string, unknown>;
    update: Record<string, unknown>;
    conflictOn: { commitmentId: string };
  }): Promise<unknown>;
  where(filter: Record<string, unknown>): {
    first(): Promise<TransitionProjectionRow | null>;
    all(): Promise<TransitionProjectionRow[]>;
    update(patch: Record<string, unknown>): Promise<unknown>;
  };
  orderBy(sel: (r: { createdAt: { asc(): unknown } }) => unknown): {
    all(): Promise<TransitionProjectionRow[]>;
  };
}

function toWire(row: TransitionProjectionRow): Record<string, unknown> {
  return { ...row, txHash: row.txHash ?? null };
}

export function createDbTransitionProjectionStore(
  model: TransitionProjectionAccessor,
): TransitionProjectionStore {
  return {
    name: "db",
    upsert: async (row) => {
      const wire = toWire(row);
      const { commitmentId: _id, ...update } = wire;
      await model.upsert({
        create: wire,
        update,
        conflictOn: { commitmentId: row.commitmentId },
      });
    },
    patch: async (commitmentId, patch) => {
      await model.where({ commitmentId }).update(patch);
    },
    get: async (commitmentId) =>
      (await model.where({ commitmentId }).first()) ?? undefined,
    listBySubject: async (s) =>
      // Rows-per-subject are small — sort client-side rather than rely
      // on where+orderBy chaining.
      (
        await model
          .where({
            subjectNamespace: s.namespace,
            subjectRefType: s.referenceType,
            subjectValue: s.value,
          })
          .all()
      ).sort((a, b) =>
        a.createdAt === b.createdAt
          ? a.commitmentId.localeCompare(b.commitmentId)
          : a.createdAt.localeCompare(b.createdAt),
      ),
    list: async () => model.orderBy((r) => r.createdAt.asc()).all(),
  };
}

/* -------------------------------- singleton -------------------------------- */

let _store: TransitionProjectionStore | undefined;

/** DATABASE_ENABLED seam (D-143): picks the prisma accessor off
 *  `getDatabase().db` when the shipped package carries
 *  StateTransitionProjection; memory otherwise (the fold is
 *  rebuildable, so the fallback loses no data). */
export function getTransitionProjectionStore(): TransitionProjectionStore {
  if (!_store) {
    const accessor = (
      getDatabase().db as {
        orm?: { public?: Record<string, TransitionProjectionAccessor> };
      } | null
    )?.orm?.public?.StateTransitionProjection;
    _store = accessor
      ? createDbTransitionProjectionStore(accessor)
      : createMemoryTransitionProjectionStore();
  }
  return _store;
}

/** Test hook — inject a backend or reset to force re-resolution. */
export function setTransitionProjectionStoreForTesting(
  store: TransitionProjectionStore | undefined,
): void {
  _store = store;
}
