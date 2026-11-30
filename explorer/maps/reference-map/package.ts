/**
 * EPIC-268 / SLICE-268-07 — the reference map package (test artifact,
 * r4 Q6): a REAL minimal package that mounts through the FULL
 * pipeline — manifest → limits → schema → compat → adapter-resolve —
 * and renders through the real renderer via builtin:fixture's
 * authored scene (4 nodes / 3 edges / 1 asset).
 *
 * Mandatory marking (enforced by MapManifestSchema): mapType
 * REFERENCE + visibility INTERNAL + dataOrigin FIXTURE. Not a public
 * map, not a showcase, never served to a world — the registry is
 * code-controlled so this package physically cannot reach the
 * public catalog (G59). All labels read TEST DATA.
 */
import type { MapPackage } from "../../lib/map-package";

export const referenceMapPackage: MapPackage = {
  manifest: {
    mapId: "reference-map",
    version: "0.1.0",
    shellApiVersion: "shell.v1",
    schemaVersion: "explorer.v1",
    title: "Reference Map — TEST DATA",
    description:
      "Internal reference package exercising the mount pipeline and " +
      "renderer end-to-end. Not a public map; all data is authored " +
      "fixture content.",
    mapType: "REFERENCE",
    visibility: "INTERNAL",
    dataOrigin: "FIXTURE",
  },
  coordinateSpace: {
    id: "reference-schematic",
    type: "SCHEMATIC",
    contentInterpretation: "ABSTRACT",
  },
  scene: {
    background: { kind: "grid" },
    camera: {
      preset: "ISO_2_5D",
      pan: { minX: -400, maxX: 400, minY: -300, maxY: 300 },
      zoom: { min: 0.5, max: 2 },
    },
    positions: [
      { slotId: "origin", x: 0, y: 0, label: "Origin" },
      { slotId: "hub-a", x: -220, y: -80, label: "Hub A" },
      { slotId: "hub-b", x: 220, y: -80, label: "Hub B" },
      { slotId: "sink", x: 0, y: 160, label: "Sink" },
    ],
    visualTheme: "evidence-ledger",
  },
  bindings: {
    projectionType: "shipment",
    supportedReality: ["PHYSICAL"],
    adapterId: "builtin:fixture",
  },
  presentation: {
    nodeLabels: {
      actor: "{label}",
      hub: "{label}",
      asset: "{displayLabel}",
    },
    edgeStyles: {
      handoff: { stroke: "#6fc7e8", width: 2 },
      default: { stroke: "#4d5a53", width: 1.5, dashed: true },
    },
    assetStyles: {
      batch: { tint: "#56e39b" },
      default: { tint: "#7c8a81" },
    },
  },
  honestyPolicy: {
    realityLabels: {
      PHYSICAL: "physical process",
    },
    syntheticDisplayRules: { alwaysMarked: true },
    evidenceVisibility: "REFS_AND_HASH",
  },
};
