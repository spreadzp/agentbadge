/**
 * EPIC-267 / SLICE-267-02 — Publication Registry (D-266-30).
 *
 * Ledger has no enumeration (PREFLIGHT): public discovery is a curated
 * capability, not a query. The registry decides WHAT may be shown;
 * current state is always a live canonical read — the registry holds
 * no status/trust/economics (G67, no stale truth copy).
 *
 * Serving semantics:
 *  - Visibility is re-checked on EVERY request (G68): a withdrawn
 *    process is denied even by a known link → PROCESS_HIDDEN.
 *  - Unknown ids (never registered) → NOT_FOUND. Hidden ≠ absent:
 *    the distinction reveals registry membership, which is curated
 *    and public-by-design — it leaks no process existence (unlisted
 *    processes are not enumerable through any endpoint).
 *  - Withdrawal (O3/PR flow) = entry visible=false in registry-data;
 *    the registry instance is immutable — a deploy swaps it wholesale.
 *    `version()` is a content hash: cache keys must include it so a
 *    withdrawn entry can never be served from a stale cache (G79).
 */

import { createHash } from "node:crypto";
import { PublicationEntrySchema, type PublicationEntry } from "./view";
import { PUBLICATION_ENTRIES } from "./registry-data";

/** Serving check outcome — the route maps reasons to error codes. */
export type VisibilityCheck =
  | { ok: true; entry: PublicationEntry }
  | { ok: false; reason: "NOT_FOUND" | "PROCESS_HIDDEN" };

export interface PublicationRegistry {
  /** Deterministic content hash — cache keys MUST include it (G79). */
  version(): string;
  /** The ONLY source of the public process list (G66): visible
   *  entries in curated order (order, then processId). */
  listPublished(): PublicationEntry[];
  /** Serving-time visibility re-check (G68). */
  checkVisible(processId: string): VisibilityCheck;
  /** Registry membership lookup (any visibility) — internal use. */
  entry(processId: string): PublicationEntry | null;
}

class RepoPublicationRegistry implements PublicationRegistry {
  readonly #byId = new Map<string, PublicationEntry>();
  readonly #published: PublicationEntry[];
  readonly #version: string;

  constructor(entries: readonly PublicationEntry[]) {
    // Schema is the boundary everywhere — entries arriving without a
    // registry-data parse get validated here; unknown keys (status,
    // trust, economics — G67 violations) are stripped, malformed ones
    // throw loudly.
    const parsed = entries.map((e) => PublicationEntrySchema.parse(e));
    for (const e of parsed) {
      if (this.#byId.has(e.processId)) {
        throw new Error(
          `publication registry: duplicate processId ${e.processId}`,
        );
      }
      this.#byId.set(e.processId, e);
    }
    this.#published = parsed
      .filter((e) => e.visible)
      .sort((x, y) => x.order - y.order || x.processId.localeCompare(y.processId));
    this.#version = createHash("sha256")
      .update(
        JSON.stringify(
          parsed.map((e) => [
            e.processId,
            e.sourceType,
            e.order,
            e.visible,
            e.featuredLabel ?? null,
          ]),
        ),
      )
      .digest("hex")
      .slice(0, 16);
  }

  version(): string {
    return this.#version;
  }

  listPublished(): PublicationEntry[] {
    return this.#published;
  }

  checkVisible(processId: string): VisibilityCheck {
    const entry = this.#byId.get(processId);
    if (entry === undefined) return { ok: false, reason: "NOT_FOUND" };
    if (!entry.visible) return { ok: false, reason: "PROCESS_HIDDEN" };
    return { ok: true, entry };
  }

  entry(processId: string): PublicationEntry | null {
    return this.#byId.get(processId) ?? null;
  }
}

/** Build a registry over an explicit entry set — tests inject their
 *  own; prod uses the curated file via the singleton below. */
export function createPublicationRegistry(
  entries: readonly PublicationEntry[],
): PublicationRegistry {
  return new RepoPublicationRegistry(entries);
}

let singleton: PublicationRegistry | null = null;

/** Prod default — curated repo entries, loaded once per process.
 *  Withdrawal is a deploy-time swap (PR → new entries → new process),
 *  matching the repo-file curation interface (O3). */
export function getPublicationRegistry(): PublicationRegistry {
  singleton ??= createPublicationRegistry(PUBLICATION_ENTRIES);
  return singleton;
}
