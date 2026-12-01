/**
 * EPIC-268 / SLICE-268-04 — scene layout & camera math. Pure
 * functions: no Pixi, no DOM — unit-testable surface for the whole
 * spatial contract:
 *
 * - isoProject: fixed ISO_2_5D preset (D-266-4), no free rotation
 *   ever (r3 Q8.8);
 * - layoutNodes: bindingKey → curated slot join; unmatched entities
 *   fall back to a deterministic periphery ring with their original
 *   label kept (D-266-5 — unknown locations get no invented coords);
 * - clampZoom/clampPan: camera bounds from the package (bounded
 *   pan/zoom, reset camera, focus selected);
 * - diffScenes: transitions between two CONFIRMED scene models
 *   (G38/G39 — animation interpolates between proven states only,
 *   never asserts intermediate positions as facts);
 * - filterModel: display-only filtering — returns a subset, the
 *   canonical model is never mutated.
 */
import type { ScenePosition } from "./map-package";
import type { SceneModel, SceneNode, SceneNodeType } from "./scene-model";

// ─── isometric projection (fixed preset) ───────────────────────────

export type IsoPreset = "ISO_2_5D" | "FLAT_2D";

export interface Point {
  x: number;
  y: number;
}

/** Fixed 2:1 isometric skew — the only projection in v1. FLAT_2D is
 *  the preset for heads-up/plain views (same pipeline, no skew). */
export function isoProject(p: Point, preset: IsoPreset): Point {
  if (preset === "FLAT_2D") return { x: p.x, y: p.y };
  return { x: p.x - p.y, y: (p.x + p.y) * 0.5 };
}

// ─── node layout ───────────────────────────────────────────────────

export interface NodeLayout {
  x: number;
  y: number;
  /** "slot" = curated package slot; "fallback" = deterministic
   *  periphery placement (declared, never hidden). */
  bound: "slot" | "fallback";
  slotId?: string;
}

const RING_RADIUS = 60; // px beyond the slot bounding box

/** Join nodes to curated slots by bindingKey === slotId. Unmatched
 *  nodes take a deterministic periphery ring — same input always
 *  gives the same layout (no invented coordinates). */
export function layoutNodes(
  nodes: readonly SceneNode[],
  positions: readonly ScenePosition[] | undefined,
): Map<string, NodeLayout> {
  const out = new Map<string, NodeLayout>();
  const slotByKey = new Map((positions ?? []).map((p) => [p.slotId, p]));

  const bbox = (positions ?? []).reduce(
    (b, p) => ({
      minX: Math.min(b.minX, p.x),
      maxX: Math.max(b.maxX, p.x),
      minY: Math.min(b.minY, p.y),
      maxY: Math.max(b.maxY, p.y),
    }),
    { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity },
  );
  const hasBBox = Number.isFinite(bbox.minX);
  const cx = hasBBox ? (bbox.minX + bbox.maxX) / 2 : 0;
  const cy = hasBBox ? (bbox.minY + bbox.maxY) / 2 : 0;
  const rx = hasBBox ? (bbox.maxX - bbox.minX) / 2 + RING_RADIUS : 180;
  const ry = hasBBox ? (bbox.maxY - bbox.minY) / 2 + RING_RADIUS : 120;

  let ringIdx = 0;
  const unbound = nodes.filter((n) => {
    const slot = n.bindingKey ? slotByKey.get(n.bindingKey) : undefined;
    if (slot) {
      out.set(n.nodeId, { x: slot.x, y: slot.y, bound: "slot", slotId: slot.slotId });
      return false;
    }
    return true;
  });
  for (const n of unbound) {
    // Deterministic: golden-angle spread over the periphery ring —
    // stable across frames for a stable node set.
    const a = ringIdx * 2.39996322972865332;
    out.set(n.nodeId, {
      x: cx + Math.cos(a) * rx,
      y: cy + Math.sin(a) * ry,
      bound: "fallback",
    });
    ringIdx += 1;
  }
  return out;
}

// ─── camera bounds ─────────────────────────────────────────────────

export interface CameraBounds {
  zoomMin: number;
  zoomMax: number;
  panMinX: number;
  panMaxX: number;
  panMinY: number;
  panMaxY: number;
}

export function cameraBoundsFor(scene?: {
  camera: { pan?: { minX: number; maxX: number; minY: number; maxY: number }; zoom?: { min: number; max: number } };
}): CameraBounds {
  return {
    zoomMin: scene?.camera.zoom?.min ?? 0.5,
    zoomMax: scene?.camera.zoom?.max ?? 2,
    panMinX: scene?.camera.pan?.minX ?? -600,
    panMaxX: scene?.camera.pan?.maxX ?? 600,
    panMinY: scene?.camera.pan?.minY ?? -400,
    panMaxY: scene?.camera.pan?.maxY ?? 400,
  };
}

export const clampZoom = (z: number, b: CameraBounds): number =>
  Math.min(b.zoomMax, Math.max(b.zoomMin, z));

export const clampPan = (p: Point, b: CameraBounds): Point => ({
  x: Math.min(b.panMaxX, Math.max(b.panMinX, p.x)),
  y: Math.min(b.panMaxY, Math.max(b.panMinY, p.y)),
});

// ─── scene diff — transitions between confirmed states ─────────────

export interface SceneTransition {
  addedNodes: string[];
  removedNodes: string[];
  addedAssets: string[];
  removedAssets: string[];
  /** Asset host changed between confirmed snapshots → the token
   *  animates between the two CONFIRMED host positions (G39 —
   *  presentation interpolation, not an evidence fact). */
  movedAssets: { assetId: string; fromHost: string; toHost: string }[];
}

export function diffScenes(
  prev: SceneModel | undefined,
  next: SceneModel,
): SceneTransition {
  const t: SceneTransition = {
    addedNodes: [],
    removedNodes: [],
    addedAssets: [],
    removedAssets: [],
    movedAssets: [],
  };
  const prevNodes = new Set((prev?.nodes ?? []).map((n) => n.nodeId));
  const nextNodes = new Set(next.nodes.map((n) => n.nodeId));
  for (const n of nextNodes) if (!prevNodes.has(n)) t.addedNodes.push(n);
  for (const n of prevNodes) if (!nextNodes.has(n)) t.removedNodes.push(n);

  const prevAssets = new Map(
    (prev?.assets ?? []).map((a) => [a.assetId, a]),
  );
  const nextAssets = new Map(next.assets.map((a) => [a.assetId, a]));
  for (const [id, a] of nextAssets) {
    const before = prevAssets.get(id);
    if (!before) {
      t.addedAssets.push(id);
    } else if (before.hostNodeId !== a.hostNodeId) {
      if (before.hostNodeId && a.hostNodeId) {
        t.movedAssets.push({
          assetId: id,
          fromHost: before.hostNodeId,
          toHost: a.hostNodeId,
        });
      }
    }
  }
  for (const id of prevAssets.keys()) {
    if (!nextAssets.has(id)) t.removedAssets.push(id);
  }
  return t;
}

// ─── display-only filtering ────────────────────────────────────────

export interface SceneFilter {
  /** Empty set = show all node types. */
  nodeTypes: ReadonlySet<SceneNodeType>;
  /** Case-insensitive substring on label/bindingKey/entity id. */
  query: string;
}

/** Match haystacks per entity kind — edges have no `label`, so their
 *  kind/endpoints are what a query can hit (268-08 audit: the old
 *  shared predicate built " undefined "-text for edges). */
const hay = (parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(" ").toLowerCase();

/** Returns a SUBSET of the model — the input is never mutated; this
 *  filters what is drawn, never what exists (D-266-18 spectator
 *  filters). Edges/assets whose anchors were filtered out are
 *  dropped with them (an orphan on screen would fabricate context). */
export function filterModel(
  model: SceneModel,
  filter: SceneFilter,
): SceneModel {
  const m = matchScene(model, filter);
  return {
    nodes: model.nodes.filter((n) => m.nodeIds.has(n.nodeId)),
    edges: model.edges.filter((e) => m.edgeIds.has(e.edgeId)),
    assets: model.assets.filter((a) => m.assetIds.has(a.assetId)),
  };
}

export interface SceneMatch {
  nodeIds: ReadonlySet<string>;
  edgeIds: ReadonlySet<string>;
  assetIds: ReadonlySet<string>;
  /** Union of all lit entity ids — feed to the canvas `activeIds`
   *  dim channel so non-matching entities DIM, never disappear
   *  (268-08 M-2: filters must not rewrite the canonical scene). */
  activeIds: ReadonlySet<string>;
  /** True when the filter actually excludes something. */
  filtering: boolean;
}

/** Which entities MATCH a display filter — the scene keeps every
 *  entity, non-matches only dim. Orphans dim with their anchors. */
export function matchScene(
  model: SceneModel,
  filter: SceneFilter,
): SceneMatch {
  const q = filter.query.trim().toLowerCase();
  const filtering = filter.nodeTypes.size > 0 || q !== "";
  const nodeIds = new Set(
    model.nodes
      .filter(
        (n) =>
          (filter.nodeTypes.size === 0 || filter.nodeTypes.has(n.nodeType)) &&
          (q === "" ||
            hay([n.nodeId, n.label, n.bindingKey]).includes(q)),
      )
      .map((n) => n.nodeId),
  );
  const edgeIds = new Set(
    model.edges
      .filter(
        (e) =>
          nodeIds.has(e.from) &&
          nodeIds.has(e.to) &&
          (q === "" || hay([e.edgeId, e.kind, e.from, e.to]).includes(q)),
      )
      .map((e) => e.edgeId),
  );
  const assetIds = new Set(
    model.assets
      .filter(
        (a) =>
          (q === "" || hay([a.assetId, a.label, a.kind]).includes(q)) &&
          (a.hostNodeId === undefined || nodeIds.has(a.hostNodeId)),
      )
      .map((a) => a.assetId),
  );
  return {
    nodeIds,
    edgeIds,
    assetIds,
    activeIds: new Set([...nodeIds, ...edgeIds, ...assetIds]),
    filtering,
  };
}

// ─── label templates (package presentation.nodeLabels) ─────────────

export function renderLabelTemplate(
  template: string | undefined,
  entity: { label: string; bindingKey?: string },
): string {
  if (!template) return entity.label;
  return template
    .replaceAll("{label}", entity.label)
    .replaceAll("{slotId}", entity.bindingKey ?? "");
}
