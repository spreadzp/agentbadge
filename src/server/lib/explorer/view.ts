/**
 * EPIC-267 / SLICE-267-01 — Explorer domain contract (view/serving
 * side): scene entities, world view, map ref, view context, snapshot
 * meta, publication record, empty/error states.
 *
 * Same contract as ./contract.ts — split only for the 20KB file cap.
 * Scene entities are PRESENTATION refs to canonical ids (never new
 * domain entities); WorldView is a viewing-mode configuration, never
 * a trust source (G47); snapshot consistency is honest (D-266-31).
 */

import { z } from "zod";
import { ISO_TS } from "@agentbadge/econ-events";
import {
  EXPLORER_SOURCE_TYPES,
  ExplorerEnvironmentSchema,
  ExplorerOperatingModeSchema,
  ExplorerRealitySchema,
  ExplorerViewModeSchema,
  SourceRefSchema,
} from "./contract";
import {
  ContentInterpretationSchema,
  CoordinateSpaceSchema,
  ExplorerPositionSchema,
} from "./spatial";

// ─── Scene entities — presentation refs, never new domain ids ────────

export const SceneNodeSchema = z.object({
  id: z.string().min(1).max(160),
  /** OPEN node kind (actor|asset|hub|…). */
  nodeType: z.string().min(1).max(64),
  /** Canonical backing ref — scene entities carry refs to canonical
   *  ids only, they are NOT new domain entities (267-01 landmine). */
  sourceRef: SourceRefSchema,
  position: ExplorerPositionSchema,
  label: z.string().min(1).max(256).optional(),
});
export type SceneNode = z.infer<typeof SceneNodeSchema>;

export const SceneEdgeSchema = z.object({
  id: z.string().min(1).max(160),
  fromNodeId: z.string().min(1).max(160),
  toNodeId: z.string().min(1).max(160),
  sourceRef: SourceRefSchema,
});
export type SceneEdge = z.infer<typeof SceneEdgeSchema>;

/** Visible asset batch (D-266-6) — canonical reference to existing
 *  ids (source_process_id / source_shipment_id / source_asset_id),
 *  NOT a new token or financial object. */
export const SceneAssetSchema = z.object({
  id: z.string().min(1).max(160),
  sourceRef: SourceRefSchema,
  displayLabel: z.string().min(1).max(128),
});
export type SceneAsset = z.infer<typeof SceneAssetSchema>;

/** Mounted scene — coordinate space + interpretation + entity lists.
 *  Scene state derives deterministically from canonical events
 *  (D-266-27); this is a projection, not a simulation state. */
export const ExplorerSceneSchema = z.object({
  coordinateSpace: CoordinateSpaceSchema,
  contentInterpretation: ContentInterpretationSchema,
  nodes: z.array(SceneNodeSchema).max(512),
  edges: z.array(SceneEdgeSchema).max(512),
  assets: z.array(SceneAssetSchema).max(256),
});
export type ExplorerScene = z.infer<typeof ExplorerSceneSchema>;

// ─── WorldView / MapRef / ViewContext (D-266-23) ─────────────────────

/** Viewing-mode configuration — NOT a source of trust (G47). */
export const WorldViewSchema = z.object({
  worldViewId: z.string().min(1).max(64),
  label: z.string().min(1).max(128),
  mode: ExplorerViewModeSchema,
  supportedReality: z.array(ExplorerRealitySchema).min(1),
  mapIds: z.array(z.string().min(1).max(64)),
  description: z.string().min(1).max(512).optional(),
});
export type WorldView = z.infer<typeof WorldViewSchema>;

/** Map identity — worldViewId ≠ mapId, different identifiers (G48). */
export const MapRefSchema = z.object({
  mapId: z.string().min(1).max(64),
  version: z.string().min(1).max(32),
  shellApiVersion: z.string().min(1).max(32),
  schemaVersion: z.string().min(1).max(32),
});
export type MapRef = z.infer<typeof MapRefSchema>;

/** Presentation context for the current view — complements, never
 *  replaces, the object-scope trust fields. `artifactId` reserved for
 *  recorded scenario artifacts (269, D-266-14). */
export const ViewContextSchema = z.object({
  viewMode: ExplorerViewModeSchema,
  reality: ExplorerRealitySchema,
  environment: ExplorerEnvironmentSchema,
  operatingMode: ExplorerOperatingModeSchema,
  artifactId: z.string().min(1).max(128).optional(),
});
export type ViewContext = z.infer<typeof ViewContextSchema>;

// ─── SnapshotMeta (D-266-31) ─────────────────────────────────────────

export const EXPLORER_CONSISTENCY = ["CONSISTENT", "DEGRADED"] as const;

/** Snapshot envelope: watermark + coverage. `snapshotVersion` is a
 *  source-scoped token — "ledger:<W>" (max ledgerSeq at build) for
 *  shipment sources, "pdemo:<computedAtMs>" for demo tasks (no
 *  ledgerSeq exists — never a fabricated watermark). CONSISTENT only
 *  on full coverage; otherwise honest DEGRADED (G69/G70). */
export const SnapshotMetaSchema = z.object({
  snapshotVersion: z.string().min(1).max(64),
  generatedAt: z.string().regex(ISO_TS),
  consistency: z.enum(EXPLORER_CONSISTENCY),
  /** bigint-serialized watermark the materialized projections
   *  confirmed through (applied_through_seq ≥ W). Absent for
   *  sources without a seq notion. */
  appliedThroughSeq: z.string().regex(/^\d+$/).optional(),
});
export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;

// ─── Publication registry record (267-02 dep) ────────────────────────

/** Curated allowlist entry (D-266-30): visibility + presentational
 *  metadata ONLY. The registry never stores or emits status/trust/
 *  economics — current state is always a live canonical read (G67).
 *  `sourceType` uses the same vocab as sourceRef.type, closed here
 *  because curation is an explicit operator act. */
export const PublicationEntrySchema = z.object({
  processId: z.string().min(1).max(256),
  sourceType: z.enum(EXPLORER_SOURCE_TYPES),
  order: z.number().int().nonnegative(),
  featuredLabel: z.string().min(1).max(128).optional(),
  description: z.string().min(1).max(1024).optional(),
  publishedAt: z.string().regex(ISO_TS),
  visible: z.boolean(),
});
export type PublicationEntry = z.infer<typeof PublicationEntrySchema>;

// ─── Empty / error states (D-266-16 — empty ≠ error) ─────────────────

/** Semantic empty states on 200-level responses — genuine "nothing to
 *  show", never masking a technical failure. */
export const EXPLORER_EMPTY_STATES = [
  "EMPTY_WORLD",
  "NO_PUBLIC_PROCESSES",
  "NO_REPLAY_AVAILABLE",
] as const;
export const ExplorerEmptyStateSchema = z.enum(EXPLORER_EMPTY_STATES);
export type ExplorerEmptyState = z.infer<typeof ExplorerEmptyStateSchema>;

/** Error-envelope codes. PROCESS_HIDDEN denies even a known link
 *  (G68); SOURCE_UNAVAILABLE / DATA_UNAVAILABLE mean the canonical
 *  source failed — an honest error, never a pretty empty scene. */
export const EXPLORER_ERROR_CODES = [
  "INVALID_ID",
  "INVALID_PARAM",
  "NOT_FOUND",
  "PROCESS_HIDDEN",
  "SOURCE_UNAVAILABLE",
  "DATA_UNAVAILABLE",
  "RATE_LIMITED",
  "UNAVAILABLE",
] as const;

/** Error envelope — mirrors LedgerErrorSchema discipline; `code` is
 *  OPEN on read so a newer code never bricks an older client. */
export const ExplorerErrorSchema = z.object({
  error: z.object({
    code: z.enum(EXPLORER_ERROR_CODES).or(z.string().min(1).max(64)),
    message: z.string().min(1).max(512),
  }),
});
export type ExplorerError = z.infer<typeof ExplorerErrorSchema>;
