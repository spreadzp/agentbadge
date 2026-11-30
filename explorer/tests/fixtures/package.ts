/**
 * Shared authored-package fixture for 268-02 tests — a minimal valid
 * MapPackage object with per-section deep-merge of `over`, plus any
 * non-section keys land at package root (strictObject probing).
 */
const SECTIONS = [
  "manifest",
  "coordinateSpace",
  "scene",
  "bindings",
  "presentation",
  "honestyPolicy",
] as const;

export const validPackage = (over: Record<string, unknown> = {}) => {
  const pkg: Record<string, unknown> = {
    manifest: {
      mapId: "pkg-map",
      version: "1.0.0",
      shellApiVersion: "shell.v1",
      schemaVersion: "explorer.v1",
      title: "Test package",
      ...(over.manifest as object | undefined),
    },
    coordinateSpace: {
      id: "cs-pkg",
      type: "SCHEMATIC",
      contentInterpretation: "ABSTRACT",
      ...(over.coordinateSpace as object | undefined),
    },
    scene: {
      background: { kind: "grid" },
      camera: { preset: "ISO_2_5D" },
      positions: [{ slotId: "a", x: 0, y: 0 }],
      visualTheme: "evidence-ledger",
      ...(over.scene as object | undefined),
    },
    bindings: {
      projectionType: "shipment",
      supportedReality: ["PHYSICAL"],
      adapterId: "builtin:shipment",
      ...(over.bindings as object | undefined),
    },
    presentation: {
      nodeLabels: { actor: "{label}" },
      edgeStyles: { default: { stroke: "#6fc7e8" } },
      assetStyles: { default: { tint: "#56e39b" } },
      ...(over.presentation as object | undefined),
    },
    honestyPolicy: {
      realityLabels: { PHYSICAL: "physical" },
      syntheticDisplayRules: { alwaysMarked: true },
      evidenceVisibility: "REFS_AND_HASH",
      ...(over.honestyPolicy as object | undefined),
    },
  };
  for (const [k, v] of Object.entries(over)) {
    if (!(SECTIONS as readonly string[]).includes(k)) pkg[k] = v;
  }
  return pkg;
};
