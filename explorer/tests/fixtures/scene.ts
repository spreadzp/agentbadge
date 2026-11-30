/**
 * EPIC-268 / SLICE-268-07 — renderer fixture: static SceneModels for
 * unit tests of renderer logic (layout join, camera clamps, diff,
 * filters, selection refs, error states) — isolated from the mount
 * contract, so renderer math is tested without packages or adapters.
 */
import type { SceneModel } from "../../lib/scene-model";
import type { MapScene } from "../../lib/map-package";

const REF = { type: "fixture", id: "scene-fixture" } as const;

/** Two-slot curated layout — node a/b bind by key, node ghost does
 *  not (exercises the fallback ring, D-266-5). */
export const fixturePositions = [
  { slotId: "slot-a", x: -160, y: -60, label: "Slot A" },
  { slotId: "slot-b", x: 160, y: -60, label: "Slot B" },
] as const;

/** Camera bounds as a package would declare them. */
export const fixtureCameraScene: MapScene = {
  background: { kind: "grid" },
  camera: {
    preset: "ISO_2_5D",
    pan: { minX: -200, maxX: 200, minY: -150, maxY: 150 },
    zoom: { min: 0.5, max: 2 },
  },
  positions: [...fixturePositions],
  visualTheme: "evidence-ledger",
};

/** Base fixture model — 4 nodes (2 bound, 1 unbound, 1 no key), 2
 *  edges, 1 hosted asset. */
export function fixtureModelA(): SceneModel {
  return {
    nodes: [
      {
        nodeId: "n:a",
        nodeType: "process",
        label: "Fixture process A",
        sourceRef: { ...REF, id: "scene-fixture/a" },
        bindingKey: "slot-a",
      },
      {
        nodeId: "n:b",
        nodeType: "hub",
        label: "Fixture hub B",
        sourceRef: { ...REF, id: "scene-fixture/b" },
        bindingKey: "slot-b",
      },
      {
        nodeId: "n:ghost",
        nodeType: "actor",
        label: "Fixture ghost (unbound)",
        sourceRef: { ...REF, id: "scene-fixture/ghost" },
        bindingKey: "no-such-slot",
      },
      {
        nodeId: "n:loose",
        nodeType: "step",
        label: "Fixture loose step",
        sourceRef: { ...REF, id: "scene-fixture/loose" },
      },
    ],
    edges: [
      {
        edgeId: "e:a-b",
        from: "n:a",
        to: "n:b",
        kind: "handoff",
        sourceRef: { ...REF, id: "scene-fixture/e-ab" },
      },
      {
        edgeId: "e:b-ghost",
        from: "n:b",
        to: "n:ghost",
        kind: "route",
        sourceRef: { ...REF, id: "scene-fixture/e-bg" },
      },
    ],
    assets: [
      {
        assetId: "a:batch",
        kind: "batch",
        label: "Fixture batch",
        sourceRef: { ...REF, id: "scene-fixture/batch" },
        hostNodeId: "n:a",
      },
    ],
  };
}

/** Second confirmed model — asset moved hosts, ghost removed, new
 *  node added (exercises confirmed→confirmed transitions, G38/G39). */
export function fixtureModelB(): SceneModel {
  const m = fixtureModelA();
  m.assets[0]!.hostNodeId = "n:b";
  m.nodes = m.nodes.filter((n) => n.nodeId !== "n:ghost");
  m.edges = m.edges.filter((e) => e.edgeId !== "e:b-ghost");
  m.nodes.push({
    nodeId: "n:new",
    nodeType: "hub",
    label: "Fixture new hub",
    sourceRef: { ...REF, id: "scene-fixture/new" },
    bindingKey: "slot-b",
  });
  return m;
}
