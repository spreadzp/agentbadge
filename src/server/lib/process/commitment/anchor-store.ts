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
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  fsyncSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { withFileLock } from "../../json-file-lock";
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
  /** N-24: atomic check+insert under the lock — returns false when the
   *  row already exists (upsert-free enqueue; a second process can't
   *  reset a live row's attempt budget). */
  putIfAbsent(r: CommitmentAnchorRecord): boolean;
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

/** 237-10 C-2 + F-5: anchored is monotonic — once a row carries the
 *  confirmed tx, no path regresses it to pending/failed_final AND the
 *  confirmed fields (artifactHash/memoId/txHash/blockNumber) are
 *  immutable — first-confirm-wins. */
function assertNoAnchoredRegression(
  cur: CommitmentAnchorRecord,
  next: CommitmentAnchorRecord,
): void {
  if (cur.status !== "anchored") return;
  if (next.status !== "anchored") {
    throw new Error(
      `anchor record ${cur.commitmentId}: anchored → ${next.status} regression refused`,
    );
  }
  for (const k of [
    "artifactHash",
    "memoId",
    "txHash",
    "blockNumber",
  ] as const) {
    if (cur[k] !== next[k]) {
      throw new Error(
        `anchor record ${cur.commitmentId}: anchored.${k} is immutable`,
      );
    }
  }
}

/* ---------------------------------- JSON ---------------------------------- */

function readJsonFile(path: string): Record<string, CommitmentAnchorRecord> {
  if (!existsSync(path)) return {};
  // 237-10 C-1: present-but-corrupt THROWS — returning {} let the next
  // write erase every anchor row (incl. confirmed txHash) silently.
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    anchors?: Record<string, CommitmentAnchorRecord>;
  };
  if (
    raw === null ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw.anchors === null ||
    typeof raw.anchors !== "object" ||
    Array.isArray(raw.anchors)
  ) {
    throw new Error(`anchor store ${path}: file present but malformed`);
  }
  // N-15/N-25: row-level validation — a garbage row fails closed at
  // READ time (one bad row stops the store — deliberate; the operator
  // runbook is: fix or delete the row, never let it sail silently).
  for (const [k, v] of Object.entries(raw.anchors)) {
    try {
      assertRowShape(v);
    } catch {
      throw new Error(`anchor store ${path}: malformed row "${k}"`);
    }
  }
  return raw.anchors;
}

/** N-36: the read-side validator also gates every WRITE — a malformed
 *  put/patch must not persist a row the next read would reject (one
 *  bad row bricks the whole store: get/list all throw). */
function assertRowShape(r: CommitmentAnchorRecord): void {
  if (
    r === null ||
    typeof r !== "object" ||
    Array.isArray(r) ||
    !["pending", "anchored", "failed_final"].includes(r.status) ||
    !Number.isInteger(r.attempts) || // N-47: NaN bricks later reads
    r.attempts < 0 ||
    typeof r.memoId !== "string" ||
    typeof r.artifactHash !== "string" ||
    (r.txHash !== undefined && typeof r.txHash !== "string") ||
    (r.blockNumber !== undefined && typeof r.blockNumber !== "string") ||
    (r.lastError !== undefined && typeof r.lastError !== "string")
    // anchored-without-proof is checked by assertAnchorable with its
    // specific error — keep the order: shape first, invariant second.
  ) {
    throw new Error(`anchor store: malformed row ${r?.commitmentId ?? "?"}`);
  }
}

function writeJsonFile(
  path: string,
  anchors: Record<string, CommitmentAnchorRecord>,
): void {
  mkdirSync(dirname(path), { recursive: true });
  // 237-10 C-1 + F-13: per-process tmp + fsync + rename + dir fsync —
  // a mid-write crash tears staging, never the live file; a power loss
  // can't revert the last rename on fsync-capable fs.
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, JSON.stringify({ anchors }, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  try {
    const d = openSync(dirname(path), "r");
    try {
      fsyncSync(d);
    } finally {
      closeSync(d);
    }
  } catch {
    /* dir fsync unsupported on some fs — file fsync+rename still landed */
  }
}

export function createJsonCommitmentAnchorStore(
  path = join(process.cwd(), ".data", "process-commitment-anchors.json"),
): CommitmentAnchorStore {
  return {
    get: (id) => {
      const m = readJsonFile(path);
      // N-15: own-property only — "constructor" keys stay absent.
      return Object.hasOwn(m, id) ? m[id] : undefined;
    },
    put: (r) =>
      // N-8: read→mutate→write under the lock (cross-process writers).
      withFileLock(path, () => {
        assertRowShape(r); // N-36
        assertAnchorable(r);
        const data = readJsonFile(path);
        const cur = data[r.commitmentId];
        if (cur) assertNoAnchoredRegression(cur, r);
        data[r.commitmentId] = r;
        writeJsonFile(path, data);
      }),
    putIfAbsent: (r) =>
      withFileLock(path, () => {
        assertRowShape(r); // N-36
        assertAnchorable(r);
        const data = readJsonFile(path);
        if (Object.hasOwn(data, r.commitmentId)) return false;
        data[r.commitmentId] = r;
        writeJsonFile(path, data);
        return true;
      }),
    patch: (id, patch) =>
      withFileLock(path, () => {
        const data = readJsonFile(path);
        const cur = data[id];
        // 237-10 C-1: silent no-op on a missing row hid the "anchor row
        // lost mid-send" path — a missing row now throws loudly.
        if (!cur)
          throw new Error(`anchor record ${id}: patch on missing row`);
        const next = { ...cur, ...patch };
        assertRowShape(next); // N-36
        assertAnchorable(next);
        assertNoAnchoredRegression(cur, next);
        data[id] = next;
        writeJsonFile(path, data);
      }),
    list: () => Object.values(readJsonFile(path)),
  };
}

/* --------------------------------- memory --------------------------------- */

export function createMemoryCommitmentAnchorStore(): CommitmentAnchorStore {
  const rows = new Map<string, CommitmentAnchorRecord>();
  return {
    get: (id) => rows.get(id),
    put: (r) => {
      assertRowShape(r); // N-36
      assertAnchorable(r);
      const cur = rows.get(r.commitmentId);
      if (cur) assertNoAnchoredRegression(cur, r);
      rows.set(r.commitmentId, { ...r });
    },
    putIfAbsent: (r) => {
      if (rows.has(r.commitmentId)) return false;
      assertRowShape(r); // N-36
      assertAnchorable(r);
      rows.set(r.commitmentId, { ...r });
      return true;
    },
    patch: (id, patch) => {
      const cur = rows.get(id);
      if (!cur) throw new Error(`anchor record ${id}: patch on missing row`);
      const next = { ...cur, ...patch };
      assertRowShape(next); // N-36
      assertAnchorable(next);
      assertNoAnchoredRegression(cur, next);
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
