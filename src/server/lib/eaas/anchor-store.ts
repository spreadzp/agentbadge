/**
 * SLICE-237-10 (F-2): verdict-anchor records + stores — extracted from
 * anchor.ts under the max-lines bound, hardened with the commitment
 * store rules proven in 237-9 triage:
 *   - atomic tmp+fsync+rename writes (mid-write crash tears staging,
 *     never the live file); dir fsync after rename;
 *   - corrupt file THROWS (fail-closed) — catch→[] let the next write
 *     erase every anchored row silently;
 *   - patch on a missing row throws (the "row lost mid-send" path used
 *     to be a silent no-op);
 *   - "anchored" is monotonic: status never regresses and the
 *     confirmed fields (artifactHash/memoId/txHash/blockNumber) are
 *     immutable — first-confirm-wins (F-5).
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
import { dirname } from "node:path";
import { withFileLock } from "../json-file-lock";
import type { Hex } from "viem";

export type AnchorStatus = "pending" | "anchored" | "failed";

export interface AnchorRecord {
  verdictId: Hex;
  memoId: Hex;
  artifactHash: Hex;
  status: AnchorStatus;
  attempts: number;
  txHash?: Hex;
  blockNumber?: string;
  lastError?: string;
}

export interface AnchorStore {
  get(verdictId: Hex): AnchorRecord | undefined;
  put(r: AnchorRecord): void;
  /** N-34/N-46: atomic insert-if-absent under the lock — REQUIRED:
   *  an optional method silently falls back to non-atomic get→put.
   *  Returns false when the row already exists. */
  putIfAbsent(r: AnchorRecord): boolean;
  /** merge patch — the only mutable update path. */
  patch(verdictId: Hex, patch: Partial<AnchorRecord>): void;
  list(): AnchorRecord[];
  /** 180-6 H-2: indexed single-record lookups for the /verify reverse
   *  resolver — stores without an index may omit these; callers fall
   *  back to a list() scan. */
  getByTxHash?(txHash: string): AnchorRecord | undefined;
  getByMemoId?(memoId: Hex): AnchorRecord | undefined;
}

/** "anchored" is unwriteable without the confirmation proof. */
export function assertAnchorable(r: AnchorRecord): void {
  if (r.status === "anchored" && (!r.txHash || !r.blockNumber)) {
    throw new Error(
      `anchor record ${r.verdictId}: status "anchored" requires txHash + blockNumber`,
    );
  }
}

/** Monotonic anchored: no status regression AND the confirmed fields
 *  are immutable (F-5 — a second confirmed tx can't rewrite the
 *  first; identity fields pinned too). */
export function assertNoAnchoredRegression(cur: AnchorRecord, next: AnchorRecord): void {
  if (cur.status !== "anchored") return;
  if (next.status !== "anchored") {
    throw new Error(
      `anchor record ${cur.verdictId}: anchored → ${next.status} regression refused`,
    );
  }
  for (const k of ["artifactHash", "memoId", "txHash", "blockNumber"] as const) {
    if (cur[k] !== next[k]) {
      throw new Error(
        `anchor record ${cur.verdictId}: anchored.${k} is immutable (${cur[k]} ≠ ${next[k]})`,
      );
    }
  }
}

function loadJson(file: string): AnchorRecord[] {
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(raw)) {
    throw new Error(`anchor store ${file}: file present but malformed`);
  }
  // N-15/N-25: row-level validation — a garbage row fails closed at
  // read time; N-36: the SAME validator gates put/patch so a bad write
  // can't brick the store for every later read.
  for (const v of raw) assertRowShape(v as AnchorRecord);
  return raw;
}

export function assertRowShape(r: AnchorRecord): void {
  if (
    r === null ||
    typeof r !== "object" ||
    Array.isArray(r) ||
    typeof r.verdictId !== "string" ||
    !["pending", "anchored", "failed"].includes(r.status) ||
    typeof r.memoId !== "string" ||
    typeof r.artifactHash !== "string" ||
    (r.txHash !== undefined && typeof r.txHash !== "string") ||
    (r.blockNumber !== undefined && typeof r.blockNumber !== "string") ||
    (r.lastError !== undefined && typeof r.lastError !== "string") ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0
    // N-47: NaN/Infinity serialize to null and brick every later read.
    // anchored-without-proof stays with assertAnchorable's error.
  ) {
    throw new Error(`anchor store: malformed row ${r?.verdictId ?? "?"}`);
  }
}

function saveJson(file: string, rows: AnchorRecord[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, JSON.stringify(rows, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const d = openSync(dirname(file), "r");
    try {
      fsyncSync(d);
    } finally {
      closeSync(d);
    }
  } catch {
    /* dir fsync unsupported on some fs — file fsync+rename still landed */
  }
}

export function createJsonAnchorStore(
  file = ".data/eaas-anchors.json",
): AnchorStore {
  const put = (rows: AnchorRecord[], r: AnchorRecord): AnchorRecord[] => {
    assertRowShape(r); // N-36
    assertAnchorable(r);
    const cur = rows.find((x) => x.verdictId === r.verdictId);
    if (cur) assertNoAnchoredRegression(cur, r);
    return [...rows.filter((x) => x.verdictId !== r.verdictId), r];
  };
  return {
    get: (id) => loadJson(file).find((r) => r.verdictId === id),
    put: (r) =>
      // N-8: read→mutate→write under the lock (cross-process writers).
      withFileLock(file, () => saveJson(file, put(loadJson(file), r))),
    putIfAbsent: (r) =>
      withFileLock(file, () => {
        const rows = loadJson(file);
        if (rows.some((x) => x.verdictId === r.verdictId)) return false;
        saveJson(file, put(rows, r));
        return true;
      }),
    patch: (id, patch) =>
      withFileLock(file, () => {
        const rows = loadJson(file);
        const cur = rows.find((r) => r.verdictId === id);
        if (!cur)
          throw new Error(`anchor record ${id}: patch on missing row`);
        const next = { ...cur, ...patch };
        assertRowShape(next); // N-36
        assertAnchorable(next);
        assertNoAnchoredRegression(cur, next);
        saveJson(file, rows.map((r) => (r.verdictId === id ? next : r)));
      }),
    list: () => loadJson(file),
    getByTxHash: (txHash) => {
      const h = txHash.toLowerCase();
      return loadJson(file).find(
        (r) => typeof r.txHash === "string" && r.txHash.toLowerCase() === h,
      );
    },
    getByMemoId: (memoId) => {
      const h = memoId.toLowerCase();
      return loadJson(file).find((r) => r.memoId.toLowerCase() === h);
    },
  };
}

export function createMemoryAnchorStore(): AnchorStore {
  const map = new Map<Hex, AnchorRecord>();
  const merge = (cur: AnchorRecord | undefined, p: Partial<AnchorRecord>) => {
    const next = { ...cur, ...p } as AnchorRecord;
    if (!cur) throw new Error(`anchor record: patch on missing row`);
    assertAnchorable(next);
    assertNoAnchoredRegression(cur, next);
    return next;
  };
  return {
    get: (id) => map.get(id),
    put: (r) => {
      assertRowShape(r);
      assertAnchorable(r);
      const cur = map.get(r.verdictId);
      if (cur) assertNoAnchoredRegression(cur, r);
      map.set(r.verdictId, { ...r });
    },
    putIfAbsent: (r) => {
      if (map.has(r.verdictId)) return false;
      assertRowShape(r);
      assertAnchorable(r);
      map.set(r.verdictId, { ...r });
      return true;
    },
    patch: (id, p) => {
      const next = merge(map.get(id), p);
      assertRowShape(next);
      map.set(id, next);
    },
    list: () => [...map.values()].map((r) => ({ ...r })),
    getByTxHash: (txHash) => {
      const h = txHash.toLowerCase();
      for (const r of map.values()) {
        if (r.txHash?.toLowerCase() === h) return r;
      }
      return undefined;
    },
    getByMemoId: (memoId) => {
      const h = memoId.toLowerCase();
      for (const r of map.values()) {
        if (r.memoId.toLowerCase() === h) return r;
      }
      return undefined;
    },
  };
}
