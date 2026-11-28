/**
 * SLICE-237-5: commitment anchor records + stores — the mutable side
 * the immutable artifact deliberately lacks (D-235-28). Statuses are
 * store rows keyed by commitmentId (the Q5 content key — never inside
 * the sealed artifact, the contract rejects anchorStatus).
 *
 * Invariants (structural — the stores refuse, not the caller):
 *   - status "anchored" is unwriteable without txHash + blockNumber
 *     (AC-4: no path marks anchored on a pending tx);
 *   - verificationResult (ACCEPTED inside the artifact) ≠ anchorStatus:
 *     the commitment is valid before anchoring — the anchor is
 *     strengthening; the API surfaces both separately (slice Landmine);
 *   - failed_final is terminal — only the manual retry path reanimates
 *     (D-237-Q3; resumePending never touches it).
 *
 * commitmentAnchorHealth feeds the 237-6 projection API `anchorHealth`
 * field — failed_final must be VISIBLE, not buried in logs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Hex } from "viem";

export type CommitmentAnchorStatus =
  | "pending"
  | "anchored"
  | "failed_final";

export interface CommitmentAnchorRecord {
  /** commitmentId.value — the D-237-Q5 content key; 1:1 with memoId. */
  commitmentId: string;
  memoId: Hex;
  artifactHash: Hex;
  status: CommitmentAnchorStatus;
  attempts: number;
  txHash?: Hex;
  blockNumber?: string;
  lastError?: string;
}

export interface CommitmentAnchorStore {
  get(commitmentId: string): CommitmentAnchorRecord | undefined;
  put(r: CommitmentAnchorRecord): void;
  /** merge patch — the only mutable update path. */
  patch(commitmentId: string, patch: Partial<CommitmentAnchorRecord>): void;
  list(): CommitmentAnchorRecord[];
}

/** AC-4 guard — "anchored" is unwriteable without confirmation proof. */
function assertAnchorable(r: CommitmentAnchorRecord): void {
  if (r.status === "anchored" && (!r.txHash || !r.blockNumber)) {
    throw new Error(
      `anchor record ${r.commitmentId}: status "anchored" requires txHash + blockNumber`,
    );
  }
}

/* ---------------------------------- JSON ---------------------------------- */

function readJsonFile(path: string): Record<string, CommitmentAnchorRecord> {
  if (!existsSync(path)) return {};
  try {
    return (
      (JSON.parse(readFileSync(path, "utf8")) as {
        anchors?: Record<string, CommitmentAnchorRecord>;
      }).anchors ?? {}
    );
  } catch {
    return {};
  }
}

function writeJsonFile(
  path: string,
  anchors: Record<string, CommitmentAnchorRecord>,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ anchors }, null, 2));
}

export function createJsonCommitmentAnchorStore(
  path = join(process.cwd(), ".data", "process-commitment-anchors.json"),
): CommitmentAnchorStore {
  return {
    get: (id) => readJsonFile(path)[id],
    put: (r) => {
      assertAnchorable(r);
      const data = readJsonFile(path);
      data[r.commitmentId] = r;
      writeJsonFile(path, data);
    },
    patch: (id, patch) => {
      const data = readJsonFile(path);
      const cur = data[id];
      if (!cur) return;
      const next = { ...cur, ...patch };
      assertAnchorable(next);
      data[id] = next;
      writeJsonFile(path, data);
    },
    list: () => Object.values(readJsonFile(path)),
  };
}

/* --------------------------------- memory --------------------------------- */

export function createMemoryCommitmentAnchorStore(): CommitmentAnchorStore {
  const rows = new Map<string, CommitmentAnchorRecord>();
  return {
    get: (id) => rows.get(id),
    put: (r) => {
      assertAnchorable(r);
      rows.set(r.commitmentId, { ...r });
    },
    patch: (id, patch) => {
      const cur = rows.get(id);
      if (!cur) return;
      const next = { ...cur, ...patch };
      assertAnchorable(next);
      rows.set(id, next);
    },
    list: () => [...rows.values()].map((r) => ({ ...r })),
  };
}

/* --------------------------- health feed (anchorHealth) -------------------- */

/** Aggregation the 237-6 projection API exposes as `anchorHealth`
 *  (D-237-Q3 — failed_final must be visible, not hidden in logs). */
export function commitmentAnchorHealth(store: CommitmentAnchorStore): {
  pending: number;
  anchored: number;
  failedFinal: number;
  total: number;
} {
  const rows = store.list();
  return {
    pending: rows.filter((r) => r.status === "pending").length,
    anchored: rows.filter((r) => r.status === "anchored").length,
    failedFinal: rows.filter((r) => r.status === "failed_final").length,
    total: rows.length,
  };
}
