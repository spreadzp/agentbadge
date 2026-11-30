/**
 * EPIC-268 / SLICE-268-07 — builtin:fixture adapter (test artifact).
 *
 * Emits a small AUTHORED scene (4 nodes / 3 edges / 1 asset) so the
 * reference map exercises the REAL renderer path end-to-end — layout
 * join, camera, selection, transitions — without a published world.
 * The adapter ignores projection content (there is no canonical
 * fixture projection); every entity carries sourceRef{type:"fixture"}
 * honestly, and the package that binds it must declare
 * mapType:REFERENCE / dataOrigin:FIXTURE (enforced in the manifest
 * schema — fixture output can never wear a live-process surface).
 */
import type { MapAdapter } from "../adapter";
import type { SceneModel } from "../scene-model";

const REF = { type: "fixture", id: "reference-map" } as const;

/** Authored test entities — deterministic, labeled as fixture data. */
const FIXTURE_MODEL: SceneModel = {
  nodes: [
    {
      nodeId: "fix:origin",
      nodeType: "process",
      label: "FIXTURE origin process",
      sourceRef: { ...REF, id: "reference-map/origin" },
      bindingKey: "origin",
    },
    {
      nodeId: "fix:hub-a",
      nodeType: "hub",
      label: "FIXTURE hub A",
      sourceRef: { ...REF, id: "reference-map/hub-a" },
      bindingKey: "hub-a",
    },
    {
      nodeId: "fix:hub-b",
      nodeType: "hub",
      label: "FIXTURE hub B",
      sourceRef: { ...REF, id: "reference-map/hub-b" },
      bindingKey: "hub-b",
    },
    {
      nodeId: "fix:sink",
      nodeType: "actor",
      label: "FIXTURE sink actor",
      sourceRef: { ...REF, id: "reference-map/sink" },
      bindingKey: "sink",
    },
  ],
  edges: [
    {
      edgeId: "fix:origin→hub-a",
      from: "fix:origin",
      to: "fix:hub-a",
      kind: "handoff",
      sourceRef: { ...REF, id: "reference-map/e-origin-a" },
    },
    {
      edgeId: "fix:origin→hub-b",
      from: "fix:origin",
      to: "fix:hub-b",
      kind: "handoff",
      sourceRef: { ...REF, id: "reference-map/e-origin-b" },
    },
    {
      edgeId: "fix:hub-a→sink",
      from: "fix:hub-a",
      to: "fix:sink",
      kind: "route",
      sourceRef: { ...REF, id: "reference-map/e-a-sink" },
    },
  ],
  assets: [
    {
      assetId: "fix:batch-1",
      kind: "batch",
      label: "FIXTURE batch asset",
      sourceRef: { ...REF, id: "reference-map/batch-1" },
      hostNodeId: "fix:origin",
    },
  ],
};

export const fixtureAdapter: MapAdapter = {
  adapterId: "builtin:fixture",
  /** Serves the package's declared projection binding — the package
   *  marks the binding type; the adapter returns authored entities
   *  regardless of projection content (that is the point of a
   *  fixture). */
  projectionType: "shipment",
  /** Code-bound marking (268-08 H-1): every mount through this
   *  adapter is FIXTURE data — the banner derives the mark from the
   *  adapter, so no manifest can silently drop it. */
  dataOrigin: "FIXTURE",
  transform: (): SceneModel => ({
    nodes: FIXTURE_MODEL.nodes.map((n) => ({ ...n })),
    edges: FIXTURE_MODEL.edges.map((e) => ({ ...e })),
    assets: FIXTURE_MODEL.assets.map((a) => ({ ...a })),
  }),
};
