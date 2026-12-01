/**
 * EPIC-269 / SLICE-269-01 — Scenario artifact manifest (D-266-32).
 *
 * An artifact is an immutable record of one record-once execution
 * through the REAL pipeline: what was selected and published — NOT a
 * ledger copy, NOT an autonomous replay (D-266-14/32). Registration
 * is authorized, idempotent and overwrite-forbidden (269-02); this
 * file owns only the schema + status vocabularies.
 *
 * Three INDEPENDENT status axes + replayAvailability are served-shape
 * fields (ArtifactView) — computed from live canonical reads on every
 * serve (269-04), NEVER stored declarations. A frozen status inside
 * an immutable record goes stale and lies (268 H-3: banner invented
 * LIVE over a dead upstream). No axis derives from another: integrity
 * VALID says "the record did not change", it says nothing about the
 * source's verdict (G72).
 *
 * Id discipline: artifactId is DERIVED — `art:` + sha256 of the
 * natural key (processId + snapshotVersion). Record-once idempotency
 * is then structural (same source+watermark → same id), and the
 * pinned hex charset makes artifactId safe as a map key AND a
 * filesystem path segment (no prototype keys, no traversal — 268
 * M-4 lesson enforced by construction, not by lookup hygiene alone).
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { ISO_TS } from "@agentbadge/econ-events";
import {
  ExplorerEnvironmentSchema,
  ExplorerOperatingModeSchema,
  ExplorerRealitySchema,
  SourceRefSchema,
} from "../explorer/contract";

// ─── Schema version ──────────────────────────────────────────────────

/** Closed set — compatibility is checked explicitly; a breaking
 *  change ships under a NEW schemaVersion, old consumers get an
 *  honest reject with the supported list (269-05). */
export const SCENARIO_ARTIFACT_SCHEMA_VERSIONS = [
  "scenario-artifact.v1",
] as const;
export const ARTIFACT_SCHEMA_VERSION: (typeof SCENARIO_ARTIFACT_SCHEMA_VERSIONS)[number] =
  "scenario-artifact.v1";

export function isSupportedSchemaVersion(v: string): boolean {
  return (SCENARIO_ARTIFACT_SCHEMA_VERSIONS as readonly string[]).includes(v);
}

// ─── Field vocab ─────────────────────────────────────────────────────

/** Derived identity: `art:` + 24 lowercase hex of the natural-key
 *  digest. Pinned charset ⇒ no `/`, `.`, control chars, prototype
 *  keys — safe both as an object key and an FS path segment. */
const ARTIFACT_ID = /^art:[0-9a-f]{24}$/;

/** Path-safe artifact version (`v<version>` lands in the payload
 *  path) — alnum-led, `.`/`-` inside, never a separator or `..`. */
const ARTIFACT_VERSION = /^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/;

/** Source watermark token — same vocab the explorer emits in
 *  SnapshotMeta: `ledger:<W>` (max ledgerSeq bound) or
 *  `pdemo:<16-hex content hash>` for sources without a seq notion.
 *  A fabricated watermark is impossible here: the token must match
 *  one of the two canonical forms. */
const SNAPSHOT_VERSION = /^(ledger:[0-9]{1,20}|pdemo:[0-9a-f]{16})$/;

/** Canonical sha256 — lowercase hex only. `z.hash("sha256")` would
 *  ALSO accept uppercase, which is non-canonical for byte-exact
 *  integrity comparison (269-04 re-hashes and compares verbatim). */
const SHA256_HEX = z.string().regex(/^[0-9a-f]{64}$/);

/** Cf/Cc control chars stripped from free-text fields (M-5 lesson:
 *  zero-width chars smuggle invisible content past a human reader). */
const stripControls = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, "");
const cleanText = (max: number) =>
  z.string().min(1).max(max).overwrite(stripControls);

// ─── source binding ──────────────────────────────────────────────────

export const ArtifactSourceSchema = z.strictObject({
  /** Canonical process identity (publication-registry processId —
   *  shipmentId, demo taskId, …). */
  processId: z.string().min(1).max(256),
  /** Canonical snapshot token the events were pinned at — the
   *  watermark this artifact claims to record (D-266-31). */
  snapshotVersion: z.string().regex(SNAPSHOT_VERSION),
  /** Reference to the canonical verdict record (VERDICTS
   *  PASS/REVISE/FAIL producer). Optional: shipment sources may have
   *  none; resolution semantics live in 269-04 source validation. */
  verdictRef: z.string().min(1).max(256).optional(),
});
export type ArtifactSource = z.infer<typeof ArtifactSourceSchema>;

// ─── events — the canonical binding ──────────────────────────────────

export const ArtifactEventRefSchema = z.strictObject({
  /** Canonical position inside the bound snapshot: ledgerSeq for
   *  ledger-backed sources (verifiable against `ledger:<W>`), the
   *  source-native ordinal for content-hash sources. */
  seq: z.number().int().positive(),
  /** Canonical event/record ref — the source's own id (evt_* for
   *  ledger events). OPEN: refs are verbatim, never re-minted. */
  eventRef: z.string().min(1).max(128),
  /** sha256 of the canonical event JSON at record time — the
   *  byte-commitment that lets 269-04 prove binding, not just naming. */
  eventHash: SHA256_HEX,
});
export type ArtifactEventRef = z.infer<typeof ArtifactEventRefSchema>;

// ─── displaySnapshot — card-level whitelist fields only ─────────────

/** The minimum of PUBLIC fields needed to render the artifact card
 *  without touching the source (D-266-32). Whitelist by construction
 *  (D-266-10): evidence content, operator principals, addresses bound
 *  to persons have no field here — absence IS the privacy boundary.
 *  This is a frozen record of what the source claimed at record time;
 *  live trust is the ArtifactView statuses, not this snapshot. */
export const ArtifactDisplaySnapshotSchema = z.strictObject({
  processId: z.string().min(1).max(256),
  sourceRef: SourceRefSchema,
  reality: ExplorerRealitySchema,
  environment: ExplorerEnvironmentSchema,
  operatingMode: ExplorerOperatingModeSchema,
  /** Source-native status verbatim at record time — OPEN string,
   *  never normalized (same discipline as ExplorerProcess.status). */
  status: z.string().min(1).max(64),
  /** Curated display metadata (operator-provided, D-266-12). */
  featuredLabel: cleanText(128).optional(),
  description: cleanText(1024).optional(),
  /** Canonical advisory flags TRUE on the source at record time —
   *  verbatim names only; detection lives in canonical replay (G75). */
  advisoryFlags: z.array(z.string().min(1).max(64)).max(32).optional(),
});
export type ArtifactDisplaySnapshot = z.infer<
  typeof ArtifactDisplaySnapshotSchema
>;

// ─── integrity ───────────────────────────────────────────────────────

export const ArtifactIntegritySchema = z.strictObject({
  /** Closed literal — a new algorithm is a schemaVersion bump, not a
   *  silent algorithm field consumers might ignore. */
  algorithm: z.literal("sha256"),
  /** sha256 of the stored payload file — computed at registration
   *  (269-03), re-verified at serve (269-04). */
  payloadHash: SHA256_HEX,
});
export type ArtifactIntegrity = z.infer<typeof ArtifactIntegritySchema>;

// ─── manifest ────────────────────────────────────────────────────────

export const ArtifactManifestSchema = z
  .strictObject({
    artifactId: z.string().regex(ARTIFACT_ID),
    version: z.string().regex(ARTIFACT_VERSION),
    schemaVersion: z.enum(SCENARIO_ARTIFACT_SCHEMA_VERSIONS),
    source: ArtifactSourceSchema,
    events: z.array(ArtifactEventRefSchema).min(1).max(4096),
    displaySnapshot: ArtifactDisplaySnapshotSchema,
    integrity: ArtifactIntegritySchema,
    recordedAt: z.string().regex(ISO_TS),
    /** What this record does NOT prove — always non-empty (D-215-3
     *  pattern): an artifact declares its own honesty limits. */
    limits: z.array(cleanText(256)).min(1).max(64),
  })
  .superRefine((m, ctx) => {
    // Equality-refine (M-8): duplicated facts must agree or the
    // manifest fails loudly — never a silent acceptance of two
    // disagreeing claims about one record.
    if (m.displaySnapshot.processId !== m.source.processId) {
      ctx.addIssue({
        code: "custom",
        path: ["displaySnapshot", "processId"],
        message: "displaySnapshot.processId must equal source.processId",
      });
    }
    if (m.displaySnapshot.sourceRef.id !== m.source.processId) {
      ctx.addIssue({
        code: "custom",
        path: ["displaySnapshot", "sourceRef", "id"],
        message: "sourceRef.id must equal source.processId",
      });
    }
    // Canonical order: seq strictly increasing — the record binds an
    // ordered canonical stream, not a bag of refs.
    for (let i = 1; i < m.events.length; i++) {
      if (m.events[i].seq <= m.events[i - 1].seq) {
        ctx.addIssue({
          code: "custom",
          path: ["events", i, "seq"],
          message: "events must be strictly ordered by seq",
        });
      }
    }
    // Watermark bound (D-266-31): a ledger:W binding claiming an
    // event past W is self-contradicting — parse fails.
    const w = parseSnapshotWatermark(m.source.snapshotVersion);
    if (w !== null) {
      for (let i = 0; i < m.events.length; i++) {
        if (BigInt(m.events[i].seq) > w) {
          ctx.addIssue({
            code: "custom",
            path: ["events", i, "seq"],
            message: `event seq exceeds snapshot watermark ${w}`,
          });
        }
      }
    }
  });
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;

// ─── served statuses (computed at serve — 269-04) ────────────────────

/** Record lifecycle: RECORDED = registered and visible per policy;
 *  REVOKED = withdrawn — visibility changed, payload NOT deleted
 *  (immutability is the invariant; revoke ≠ delete). */
export const RECORDING_STATUSES = ["RECORDED", "REVOKED"] as const;

/** Hash check of the stored payload (269-04): UNVERIFIED until the
 *  first check runs — never an optimistic default. */
export const INTEGRITY_STATUSES = ["UNVERIFIED", "VALID", "INVALID"] as const;

/** Canonical source binding (269-04): SOURCE_VERIFIED only when the
 *  process exists AND a canonical verdict exists AND the event
 *  binding checks out (G55). Synthetic-issuer sources cap at
 *  UNVERIFIED — asserted identity ≠ proven measurement (D-266-33). */
export const SOURCE_STATUSES = [
  "UNVERIFIED",
  "SOURCE_VERIFIED",
  "NOT_VERIFIABLE",
] as const;

export const ARTIFACT_REPLAY_AVAILABILITY = [
  "AVAILABLE",
  "SOURCE_UNAVAILABLE",
  "PARTIALLY_AVAILABLE",
] as const;

/** Served shape: stored manifest + statuses computed from live
 *  canonical reads at request time. The axes are INDEPENDENT by
 *  design (D-266-32) — never fold one into another (that would be
 *  the "single green VERIFIED" lie G72 forbids). */
export const ArtifactViewSchema = z.strictObject({
  manifest: ArtifactManifestSchema,
  recordingStatus: z.enum(RECORDING_STATUSES),
  integrityStatus: z.enum(INTEGRITY_STATUSES),
  sourceStatus: z.enum(SOURCE_STATUSES),
  replayAvailability: z.enum(ARTIFACT_REPLAY_AVAILABILITY),
});
export type ArtifactView = z.infer<typeof ArtifactViewSchema>;

export type RecordingStatus = (typeof RECORDING_STATUSES)[number];
export type IntegrityStatus = (typeof INTEGRITY_STATUSES)[number];
export type SourceStatus = (typeof SOURCE_STATUSES)[number];
export type ReplayAvailability = (typeof ARTIFACT_REPLAY_AVAILABILITY)[number];

// ─── helpers ─────────────────────────────────────────────────────────

/** Deterministic artifactId from the natural key — record-once
 *  idempotency by construction: re-registering the same
 *  (processId, snapshotVersion) can only ever produce THIS id. */
export function artifactIdFor(
  processId: string,
  snapshotVersion: string,
): string {
  const digest = createHash("sha256")
    .update(processId)
    .update("\0")
    .update(snapshotVersion)
    .digest("hex");
  return `art:${digest.slice(0, 24)}`;
}

/** The watermark a `ledger:<W>` snapshotVersion declares — null for
 *  content-hash sources that have no seq notion (never fabricated). */
export function parseSnapshotWatermark(snapshotVersion: string): bigint | null {
  const m = /^ledger:([0-9]{1,20})$/.exec(snapshotVersion);
  return m === null ? null : BigInt(m[1]);
}
