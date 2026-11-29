/**
 * EPIC-267 / SLICE-267-01 — Explorer spatial primitives (D-266-25):
 * Position union, CoordinateSpace, content interpretation. Shared by
 * the process-side contract (step.position) and the view-side scene
 * entities — split for the file-size caps; no domain logic here.
 */

import { z } from "zod";

/** Display coordinate — union{slot|geo}. NEVER substitutes the original
 *  business `where` label (G35); unknown locations get a fallback slot
 *  + original label by the map adapter, not invented geo (D-266-5). */
export const ExplorerPositionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("slot"),
    slotId: z.string().min(1).max(64),
  }),
  z.object({
    kind: z.literal("geo"),
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
]);
export type ExplorerPosition = z.infer<typeof ExplorerPositionSchema>;

export const EXPLORER_COORDINATE_SPACE_TYPES = ["SCHEMATIC", "GEO"] as const;
export const CoordinateSpaceSchema = z.object({
  id: z.string().min(1).max(64),
  /** v1 implements SCHEMATIC only; GEO is reserved in the contract
   *  without a GIS renderer (D-266-25, G36/G37). */
  type: z.enum(EXPLORER_COORDINATE_SPACE_TYPES),
  /** CRS identifier when type=GEO (e.g. "EPSG:4326"). */
  crs: z.string().min(1).max(64).optional(),
});
export type CoordinateSpace = z.infer<typeof CoordinateSpaceSchema>;

/** What the rendered geography MEANS — interpretation of content, not
 *  a separate coordinate system (GEO_ANCHORED_FICTIONAL = GEO space +
 *  FICTIONAL_OVERLAY, D-266-25). */
export const CONTENT_INTERPRETATIONS = [
  "REAL_GEOGRAPHY",
  "FICTIONAL_OVERLAY",
  "ABSTRACT",
] as const;
export const ContentInterpretationSchema = z.enum(CONTENT_INTERPRETATIONS);
export type ContentInterpretation = z.infer<typeof ContentInterpretationSchema>;
