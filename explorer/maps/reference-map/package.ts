/**
 * EPIC-268 / SLICE-268-02 — minimal valid internal package.
 *
 * REFERENCE/TEST DATA: proves the real mount pipeline end-to-end
 * (268-02 AC) and seeds the reference artifact 268-07 grows into a
 * full renderer fixture. Not a public map and not a showcase —
 * authored content is deliberately small; honestyPolicy wishes are
 * cosmetic only (trust chrome stays the shell's job).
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
      "Minimal internal package used to prove the mount pipeline. " +
      "Not a public map; labels are test data.",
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
    adapterId: "builtin:shipment",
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
