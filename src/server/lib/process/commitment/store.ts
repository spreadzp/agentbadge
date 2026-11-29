/**
 * SLICE-237-3: CommitmentStore — persistence for issued
 * StateTransitionCommitments. Same pattern as eaas/store.ts: a backend
 * interface + json impl (default) + a singleton accessor with a test
 * hook. `put` is idempotent on commitmentId — the D-237-Q5 content
 * key makes a re-created transition a no-op, not a rewrite; the
 * artifact is immutable and there is deliberately NO update path
 * (slice AC).
 *
 * Backends: json (default, .data/process-commitments.json) and
 * memory (tests). A db backend belongs to EPIC-260's DB surface —
 * same boundary the verdict store notes.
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
import type { CommitmentStorePort } from "./create";
import type { StateTransitionCommitment } from "./artifact";

export interface StoredCommitment {
  artifact: StateTransitionCommitment;
  /** Store-row metadata — never inside the artifact (it is
   *  cryptographically sealed, no timestamps by design). */
  storedAt: string;
}

export interface CommitmentStore extends CommitmentStorePort {
  name: "json" | "memory";
  /** Idempotent by commitmentId.value — same id is a no-op. Returns
   *  the row that is ACTUALLY stored (the written one, or the
   *  pre-existing winner) so `created` is never claimed for content
   *  that is not on disk (237-10 M-1). */
  put(stored: StoredCommitment): { created: boolean; stored: StoredCommitment };
  get(commitmentId: string): StoredCommitment | undefined;
  /** Newest stored first. */
  list(limit?: number): StoredCommitment[];
}

const DEFAULT_LIST_LIMIT = 100;

function sortNewestFirst(list: StoredCommitment[]): StoredCommitment[] {
  return [...list].sort((a, b) => b.storedAt.localeCompare(a.storedAt));
}

/* ---------------------------------- JSON ---------------------------------- */

interface CommitmentJsonFile {
  commitments: Record<string, StoredCommitment>;
}

function readJsonFile(path: string): CommitmentJsonFile {
  if (!existsSync(path)) return { commitments: {} };
  // 237-10 C-1: a present-but-unreadable file THROWS — an empty map
  // here let the next put rewrite the file with only the new row,
  // silently erasing the artifact SoT. Absent file = empty; corrupt
  // file = loud failure an operator must resolve.
  const raw = JSON.parse(readFileSync(path, "utf8")) as CommitmentJsonFile;
  if (
    raw === null ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw.commitments === null ||
    typeof raw.commitments !== "object" ||
    Array.isArray(raw.commitments)
  ) {
    throw new Error(`commitment store ${path}: file present but malformed`);
  }
  // N-15: row-level validation — a null/array/garbage row fails closed
  // like the file check (a silent `undefined` would let put overwrite
  // it or a list() consumer crash on .artifact access).
  for (const [k, v] of Object.entries(raw.commitments)) {
    if (
      v === null ||
      typeof v !== "object" ||
      Array.isArray(v) ||
      v.artifact === null ||
      typeof v.artifact !== "object" ||
      typeof v.storedAt !== "string"
    ) {
      throw new Error(
        `commitment store ${path}: malformed row "${k}"`,
      );
    }
  }
  return { commitments: raw.commitments };
}

function writeJsonFile(path: string, data: CommitmentJsonFile): void {
  mkdirSync(dirname(path), { recursive: true });
  // 237-10 C-1 + F-13: per-process tmp + fsync + rename + dir fsync —
  // a crash mid-write tears the staging file, never the live one;
  // a power loss can't revert the rename on fsync-capable fs.
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2));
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

export function createJsonCommitmentStore(
  path = join(process.cwd(), ".data", "process-commitments.json"),
): CommitmentStore {
  return {
    name: "json",
    put(stored) {
      // N-8: the read→mutate→write must hold the lock — a second
      // process (retry script, co-tenant container) races otherwise.
      return withFileLock(path, () => {
        const data = readJsonFile(path);
        const id = stored.artifact.commitmentId.value;
        const existing = data.commitments[id];
        if (existing) return { created: false, stored: existing }; // idempotent
        data.commitments[id] = stored;
        writeJsonFile(path, data);
        return { created: true, stored };
      });
    },
    get(commitmentId) {
      const m = readJsonFile(path).commitments;
      // N-15: plain-Record lookup returns prototype members for keys
      // like "constructor" — gate on own-property.
      return Object.hasOwn(m, commitmentId) ? m[commitmentId] : undefined;
    },
    list(limit = DEFAULT_LIST_LIMIT) {
      return sortNewestFirst(Object.values(readJsonFile(path).commitments))
        .slice(0, limit);
    },
  };
}

/* --------------------------------- memory --------------------------------- */

export function createMemoryCommitmentStore(): CommitmentStore {
  const rows = new Map<string, StoredCommitment>();
  return {
    name: "memory",
    put(stored) {
      const id = stored.artifact.commitmentId.value;
      const existing = rows.get(id);
      if (existing) return { created: false, stored: existing }; // idempotent
      rows.set(id, stored);
      return { created: true, stored };
    },
    get(commitmentId) {
      return rows.get(commitmentId);
    },
    list(limit = DEFAULT_LIST_LIMIT) {
      return sortNewestFirst([...rows.values()]).slice(0, limit);
    },
  };
}

/* ------------------------------- singleton -------------------------------- */

let _store: CommitmentStore | undefined;

/**
 * Shared backend — ARC_PROCESS_COMMITMENT_STORE (json | memory).
 * Default json; "memory" exists for embedded/test runs. The pipeline
 * wiring (lazy-materialization trigger, D-237-Q2) resolves through
 * this accessor.
 */
export function getCommitmentStore(): CommitmentStore {
  if (!_store) {
    const kind = (
      process.env.ARC_PROCESS_COMMITMENT_STORE ?? "json"
    ).toLowerCase();
    _store =
      kind === "memory"
        ? createMemoryCommitmentStore()
        : createJsonCommitmentStore();
  }
  return _store;
}

/** Test hook — inject a backend or reset to force re-resolution. */
export function setCommitmentStoreForTesting(
  store: CommitmentStore | undefined,
): void {
  _store = store;
}
