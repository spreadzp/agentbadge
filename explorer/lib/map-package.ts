/**
 * EPIC-268 / SLICE-268-02 — declarative Map Package schema (D-266-24).
 *
 * A package is DATA/CONFIG, never code: the adapter lives in trusted
 * application code (268-03), the package only declares which adapter
 * it binds to. strictObject everywhere — undeclared fields fail the
 * parse loudly (the whitelist-by-construction discipline of 267).
 *
 * honestyPolicy is an author WISH, not a protection: the mandatory
 * trust chrome is the shell's job (268-06, D-266-26) and a package
 * can never mark data PHYSICAL/VERIFIED by declaration (G43/G52).
 * A package also cannot change verification/settlement semantics
 * (G33) — bindings.projectionType only selects which canonical
 * projection the adapter reads.
 */
import { z } from "zod";
import {
  ContentInterpretationSchema,
  ExplorerRealitySchema,
  EXPLORER_SOURCE_TYPES,
} from "./contract";

// ─── shared field vocab ────────────────────────────────────────────

/** Asset reference — allowlist BY CONSTRUCTION: only local public
 *  paths under /maps-assets/, never an arbitrary URL (G63). The
 *  extension allowlist is enforced by package-limits deep-check. */
export const ASSET_REF = /^\/maps-assets\/[\w./-]{1,120}$/;
/** Asset extension whitelist — .svg intentionally absent (268-08):
 *  SVG can embed external references; nothing loads assets in v1,
 *  so the allowlist stays raster-only rather than trusting a format
 *  the renderer has not vetted. */
export const ALLOWED_ASSET_EXTENSIONS = [
  ".png",
  ".webp",
  ".avif",
  ".jpg",
  ".jpeg",
] as const;

/** Exactly #rrggbb — the renderer parses 6-digit hex; 3/8-digit
 *  forms would silently produce wrong colors (268-08 audit). */
const colorToken = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const themeId = z.enum(["evidence-ledger"]);
const labelTemplate = z.string().min(1).max(128);
const styleKey = z.string().min(1).max(64);

// ─── manifest — same identity fields as the contract MapRef ────────

export const MapManifestSchema = z
  .strictObject({
    mapId: z.string().min(1).max(64),
    version: z.string().min(1).max(32),
    shellApiVersion: z.string().min(1).max(32),
    schemaVersion: z.string().min(1).max(32),
    title: z.string().min(1).max(128),
    description: z.string().min(1).max(512).optional(),
    /** Reference marking (268-07): test packages must declare all
     *  three so the shell can mark them permanently; consistency is
     *  enforced below — REFERENCE ⇒ INTERNAL+FIXTURE, FIXTURE data ⇒
     *  REFERENCE map. A public map simply omits the fields. */
    mapType: z.enum(["PUBLIC", "REFERENCE"]).optional(),
    visibility: z.enum(["PUBLIC", "INTERNAL"]).optional(),
    dataOrigin: z.enum(["LIVE", "FIXTURE"]).optional(),
  })
  .superRefine((m, ctx) => {
    if (
      m.mapType === "REFERENCE" &&
      (m.visibility !== "INTERNAL" || m.dataOrigin !== "FIXTURE")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["mapType"],
        message:
          "REFERENCE maps must declare visibility:INTERNAL and " +
          "dataOrigin:FIXTURE — mandatory test-data marking",
      });
    }
    if (m.dataOrigin === "FIXTURE" && m.mapType !== "REFERENCE") {
      ctx.addIssue({
        code: "custom",
        path: ["dataOrigin"],
        message:
          "FIXTURE data must be marked mapType:REFERENCE — fixture " +
          "content can never wear a live-process surface",
      });
    }
  });
export type MapManifest = z.infer<typeof MapManifestSchema>;

// ─── coordinate space (interpretation inside, per slice shape) ─────

export const MapCoordinateSpaceSchema = z.strictObject({
  id: z.string().min(1).max(64),
  type: z.enum(["SCHEMATIC", "GEO"]),
  crs: z.string().min(1).max(64).optional(),
  contentInterpretation: ContentInterpretationSchema,
});
export type MapCoordinateSpace = z.infer<typeof MapCoordinateSpaceSchema>;

// ─── scene — fixed camera preset + bounded pan/zoom (r3 Q8.8) ──────

export const SCENE_CAMERA_PRESETS = ["ISO_2_5D", "FLAT_2D"] as const;

export const SceneCameraSchema = z
  .strictObject({
    preset: z.enum(SCENE_CAMERA_PRESETS),
    pan: z
      .strictObject({
        minX: z.number(),
        maxX: z.number(),
        minY: z.number(),
        maxY: z.number(),
      })
      .optional(),
    zoom: z
      .strictObject({ min: z.number().positive(), max: z.number().positive() })
      .optional(),
  })
  .superRefine((c, ctx) => {
    // Bounds must be ordered — an inverted box would clamp the camera
    // into an unreachable/undefined state (268-08 audit).
    if (c.pan && (c.pan.minX > c.pan.maxX || c.pan.minY > c.pan.maxY)) {
      ctx.addIssue({
        code: "custom",
        path: ["pan"],
        message: "camera pan bounds must satisfy min <= max",
      });
    }
    if (c.zoom && c.zoom.min > c.zoom.max) {
      ctx.addIssue({
        code: "custom",
        path: ["zoom"],
        message: "camera zoom bounds must satisfy min <= max",
      });
    }
  });
export type SceneCamera = z.infer<typeof SceneCameraSchema>;

/** Coordinate range cap (G63): schematic coords are canvas units,
 *  hard-bounded so a package cannot spray the plane. */
export const COORD_LIMIT = 10_000;

export const ScenePositionSchema = z.strictObject({
  slotId: z.string().min(1).max(64),
  x: z.number().min(-COORD_LIMIT).max(COORD_LIMIT),
  y: z.number().min(-COORD_LIMIT).max(COORD_LIMIT),
  label: z.string().min(1).max(128).optional(),
});
export type ScenePosition = z.infer<typeof ScenePositionSchema>;

export const SceneBackgroundSchema = z.strictObject({
  kind: z.enum(["solid", "grid", "asset"]),
  asset: z.string().regex(ASSET_REF).optional(),
});

export const MapSceneSchema = z.strictObject({
  background: SceneBackgroundSchema,
  camera: SceneCameraSchema,
  /** Curated slot layout (D-266-5): adapter binds scene entities to
   *  named slots — never invented coordinates. */
  positions: z.array(ScenePositionSchema).max(512),
  visualTheme: themeId,
});
export type MapScene = z.infer<typeof MapSceneSchema>;

// ─── bindings — which canonical projection + which trusted adapter ─

export const MapBindingsSchema = z.strictObject({
  /** Canonical projection this map's adapter consumes — same closed
   *  set as sourceRef.type (267 contract). */
  projectionType: z.enum(EXPLORER_SOURCE_TYPES),
  supportedReality: z.array(ExplorerRealitySchema).min(1),
  /** Resolves against the trusted adapter allowlist (268-03 iface);
   *  v1 builtin slots only — adapter code is never in the package. */
  adapterId: z.string().min(1).max(64),
});
export type MapBindings = z.infer<typeof MapBindingsSchema>;

// ─── presentation — style config only, no truth claims ─────────────

export const EdgeStyleSchema = z.strictObject({
  stroke: colorToken,
  width: z.number().min(0.5).max(12).optional(),
  dashed: z.boolean().optional(),
});

export const AssetStyleSchema = z.strictObject({
  icon: z.string().regex(ASSET_REF).optional(),
  tint: colorToken.optional(),
});

export const MapPresentationSchema = z.strictObject({
  /** nodeType → label template ({label}, {slotId} placeholders). */
  nodeLabels: z.record(styleKey, labelTemplate),
  /** edge kind → stroke style. */
  edgeStyles: z.record(styleKey, EdgeStyleSchema),
  /** asset kind → icon/tint. */
  assetStyles: z.record(styleKey, AssetStyleSchema),
});
export type MapPresentation = z.infer<typeof MapPresentationSchema>;

// ─── honesty policy — author wishes, never enforcement ─────────────

export const EVIDENCE_VISIBILITIES = [
  "REFS_AND_HASH",
  "REFS_ONLY",
  "HIDDEN",
] as const;

export const HonestyPolicySchema = z.strictObject({
  /** Reality → display label the map prefers (the trust chrome still
   *  renders platform fields verbatim — this is cosmetic). */
  realityLabels: z.partialRecord(
    z.enum(["PHYSICAL", "VIRTUAL", "DIGITAL"]),
    labelTemplate,
  ),
  /** How the map asks to display synthetic marks (shell decides). */
  syntheticDisplayRules: z.strictObject({
    alwaysMarked: z.boolean(),
    showOrigin: z.boolean().optional(),
  }),
  evidenceVisibility: z.enum(EVIDENCE_VISIBILITIES),
});
export type HonestyPolicy = z.infer<typeof HonestyPolicySchema>;

// ─── the package ───────────────────────────────────────────────────

export const MapPackageSchema = z
  .strictObject({
    manifest: MapManifestSchema,
    coordinateSpace: MapCoordinateSpaceSchema,
    scene: MapSceneSchema,
    bindings: MapBindingsSchema,
    presentation: MapPresentationSchema,
    honestyPolicy: HonestyPolicySchema,
  })
  .superRefine((p, ctx) => {
    // Marking bound to the adapter, not only self-declared (268-08
    // H-1): the fixture adapter emits authored test entities, so a
    // package binding it MUST carry the full REFERENCE trio — the
    // marking can no longer be omitted while keeping the adapter.
    if (
      p.bindings.adapterId === "builtin:fixture" &&
      (p.manifest.mapType !== "REFERENCE" ||
        p.manifest.visibility !== "INTERNAL" ||
        p.manifest.dataOrigin !== "FIXTURE")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["bindings", "adapterId"],
        message:
          "builtin:fixture requires mapType:REFERENCE + " +
          "visibility:INTERNAL + dataOrigin:FIXTURE — fixture output " +
          "can never wear an unmarked surface",
      });
    }
  });
export type MapPackage = z.infer<typeof MapPackageSchema>;
