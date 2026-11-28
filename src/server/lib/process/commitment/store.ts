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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommitmentStorePort } from "./artifact";
import type { StateTransitionCommitment } from "./artifact";

export interface StoredCommitment {
  artifact: StateTransitionCommitment;
  /** Store-row metadata — never inside the artifact (it is
   *  cryptographically sealed, no timestamps by design). */
  storedAt: string;
}

export interface CommitmentStore extends CommitmentStorePort {
  name: "json" | "memory";
  /** Idempotent by commitmentId.value — same id is a no-op. */
  put(stored: StoredCommitment): void;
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
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as CommitmentJsonFile;
    return { commitments: raw.commitments ?? {} };
  } catch {
    return { commitments: {} };
  }
}

function writeJsonFile(path: string, data: CommitmentJsonFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
}

export function createJsonCommitmentStore(
  path = join(process.cwd(), ".data", "process-commitments.json"),
): CommitmentStore {
  return {
    name: "json",
    put(stored) {
      const data = readJsonFile(path);
      const id = stored.artifact.commitmentId.value;
      if (data.commitments[id]) return; // idempotent
      data.commitments[id] = stored;
      writeJsonFile(path, data);
    },
    get(commitmentId) {
      return readJsonFile(path).commitments[commitmentId];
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
      if (!rows.has(id)) rows.set(id, stored); // idempotent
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
