/**
 * EPIC-267 / SLICE-267-03 — curated world/map configuration.
 *
 * World Views and Map descriptors are repo config (D-266-23): a
 * WorldView is a viewing-mode configuration, never a trust source
 * (G47). `servedSourceTypes` declares which canonical sources a map
 * projects — Live World never merges incompatible domains into one
 * scene (G49): PoF map = shipments, dev-pipeline map = demo tasks.
 * Scene assembly itself lands with the map adapters (268/270) —
 * v1 serves the descriptor + published process list.
 */

import { EXPLORER_SCHEMA_VERSION } from "./contract";
import {
  MapRefSchema,
  WorldViewSchema,
  type MapRef,
  type WorldView,
} from "./view";
import {
  CoordinateSpaceSchema,
  ContentInterpretationSchema,
} from "./spatial";
import { z } from "zod";

export const ExplorerMapDescriptorSchema = z.object({
  ref: MapRefSchema,
  coordinateSpace: CoordinateSpaceSchema,
  contentInterpretation: ContentInterpretationSchema,
  /** Canonical sources this map projects — curated, closed set. */
  servedSourceTypes: z.array(z.enum(["shipment", "process-demo-task"])).min(1),
});
export type ExplorerMapDescriptor = z.infer<typeof ExplorerMapDescriptorSchema>;
export type { MapRef, WorldView };

const WORLDS_RAW: WorldView[] = [
  {
    worldViewId: "live-world",
    label: "Live World — real processes",
    mode: "LIVE",
    supportedReality: ["PHYSICAL", "DIGITAL"],
    mapIds: ["pof-map", "dev-pipeline-map"],
    description:
      "Real verified processes only — honest rarity over invented density.",
  },
];

const MAPS_RAW: ExplorerMapDescriptor[] = [
  {
    ref: {
      mapId: "pof-map",
      version: "0.1.0",
      shellApiVersion: "shell.v1",
      schemaVersion: EXPLORER_SCHEMA_VERSION,
    },
    coordinateSpace: { id: "pof-schematic", type: "SCHEMATIC" },
    contentInterpretation: "ABSTRACT",
    servedSourceTypes: ["shipment"],
  },
  {
    ref: {
      mapId: "dev-pipeline-map",
      version: "0.1.0",
      shellApiVersion: "shell.v1",
      schemaVersion: EXPLORER_SCHEMA_VERSION,
    },
    coordinateSpace: { id: "dev-schematic", type: "SCHEMATIC" },
    contentInterpretation: "ABSTRACT",
    servedSourceTypes: ["process-demo-task"],
  },
];

export const EXPLORER_WORLDS = WORLDS_RAW.map((w) => WorldViewSchema.parse(w));
export const EXPLORER_MAPS = MAPS_RAW.map((m) =>
  ExplorerMapDescriptorSchema.parse(m),
);
