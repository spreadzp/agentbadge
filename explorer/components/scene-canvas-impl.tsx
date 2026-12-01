"use client";

/**
 * EPIC-268 / SLICE-268-04 — PixiJS scene surface (D-266-4, D-271-16).
 *
 * Limited 2.5D canvas: scene graph (edges/nodes/assets/labels
 * containers), fixed isometric preset, bounded pan + zoom from the
 * package camera (r3 Q8.8 — no free rotation, no minimap), tap
 * selection with hover indication, transitions between CONFIRMED
 * scene models only (G38/G39 — ticker interpolates presentation,
 * never asserts intermediate positions as facts).
 */
import { useEffect, useRef, useState } from "react";
import { Application, Container, Graphics, Text } from "pixi.js";
import {
  cameraBoundsFor,
  clampPan,
  clampZoom,
  diffScenes,
  isoProject,
  renderLabelTemplate,
  type IsoPreset,
  type NodeLayout,
} from "@/lib/iso";
import type { MapPresentation, MapScene } from "@/lib/map-package";
import type {
  SceneModel,
  SceneNode,
  SceneNodeType,
} from "@/lib/scene-model";

export interface SceneEntityRef {
  kind: "node" | "edge" | "asset";
  id: string;
  label: string;
  sourceRef: { type: string; id: string };
}

export interface SceneCanvasProps {
  model: SceneModel;
  layout: ReadonlyMap<string, NodeLayout>;
  scene?: MapScene;
  presentation?: MapPresentation;
  selected: SceneEntityRef | null;
  onSelect: (e: SceneEntityRef | null) => void;
  /** Replay-sync (268-05): entity ids confirmed at the current
   *  position — others draw dimmed, never hidden (a hidden entity
   *  would fabricate emptiness). Absent = no dimming. */
  activeIds?: ReadonlySet<string>;
  /** a11y (268-06): id of the text alternative element (entity list /
   *  canonical timeline) — wired to aria-describedby so the canvas is
   *  announced as "same data in text form at …". */
  describedBy?: string;
}

const NODE_TINT: Record<SceneNodeType, number> = {
  process: 0x56e39b,
  step: 0x6fc7e8,
  actor: 0xe8b86f,
  hub: 0x9b8ce8,
  asset: 0xe86f8a,
};
const EDGE_DEFAULT = 0x4d5a53;
const ASSET_TINT = 0x56e39b;
const TEXT = 0xa8b5ac;
const SELECT = 0xffffff;
const FALLBACK_DIM = 0.45;

/** #rrggbb → Pixi color int. The schema restricts color tokens to
 *  exactly 6 digits (268-02); anything else falls back to the
 *  neutral edge tone rather than silently parsing "#rgb"/"#rrggbbaa"
 *  into a wrong color (268-08 audit nit). */
const hex = (s: string): number =>
  /^#[0-9a-fA-F]{6}$/.test(s) ? parseInt(s.slice(1), 16) : EDGE_DEFAULT;

interface Tween {
  kind: "move" | "fade";
  obj: Container;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  fromA?: number;
  toA?: number;
  t: number;
  dur: number;
  done?: () => void;
}

/** Presentation-only interpolation between confirmed states — the
 *  animation clock is not a business clock (G39). */
const newTween = (t: Omit<Tween, "t" | "dur"> & { dur?: number }): Tween => ({
  dur: 550,
  ...t,
  t: 0,
});

export default function SceneCanvasImpl({
  model,
  layout,
  scene,
  presentation,
  selected,
  onSelect,
  activeIds,
  describedBy,
}: SceneCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<Application | null>(null);
  const layersRef = useRef<{
    world: Container;
    edges: Container;
    nodes: Container;
    assets: Container;
    labels: Container;
    ring: Graphics;
  } | null>(null);
  const camRef = useRef({ zoom: 1, pan: { x: 0, y: 0 } });
  const boundsRef = useRef(cameraBoundsFor(scene));
  const tweensRef = useRef<Tween[]>([]);
  const prevModelRef = useRef<SceneModel | undefined>(undefined);
  const nodeViewsRef = useRef(new Map<string, Container>());
  const assetViewsRef = useRef(new Map<string, Container>());
  const nodePosRef = useRef(new Map<string, { x: number; y: number }>());
  const edgeMetaRef = useRef(new Map<Container, { from: string; to: string }>());
  const onSelectRef = useRef(onSelect);
  const selectedRef = useRef(selected);
  // Pixi init is async (app.init()): effects that draw must re-run
  // when the app becomes ready — a ref alone never triggers that.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  useEffect(() => {
    boundsRef.current = cameraBoundsFor(scene);
  }, [scene]);

  // ── init once ──────────────────────────────────────────────────
  useEffect(() => {
    const host = hostRef.current;
    const nodeViews = nodeViewsRef.current;
    const assetViews = assetViewsRef.current;
    const nodePos = nodePosRef.current;
    if (!host) return;
    const app = new Application();
    let cancelled = false;
    let dragging = false;
    let last = { x: 0, y: 0 };

    void (async () => {
      await app.init({
        resizeTo: host,
        backgroundAlpha: 0,
        antialias: true,
        resolution: Math.min(globalThis.devicePixelRatio || 1, 2),
        autoDensity: true,
      });
      if (cancelled) return;
      appRef.current = app;
      host.appendChild(app.canvas as HTMLCanvasElement);

      const world = new Container();
      const edges = new Container();
      const nodes = new Container();
      const assets = new Container();
      const labels = new Container();
      const ring = new Graphics();
      world.addChild(edges, nodes, assets, labels, ring);
      app.stage.addChild(world);
      layersRef.current = { world, edges, nodes, assets, labels, ring };
      world.position.set(app.screen.width / 2, app.screen.height / 2 - 40);
      setReady(true);

      // bounded zoom (wheel) + bounded pan (stage drag)
      app.canvas.addEventListener(
        "wheel",
        (ev: WheelEvent) => {
          ev.preventDefault();
          const c = camRef.current;
          const next = clampZoom(
            c.zoom * (ev.deltaY < 0 ? 1.1 : 0.9),
            boundsRef.current,
          );
          c.zoom = next;
          world.scale.set(next);
        },
        { passive: false },
      );
      app.stage.eventMode = "static";
      app.stage.hitArea = app.screen;
      app.stage.on("pointerdown", (ev) => {
        dragging = true;
        last = { x: ev.global.x, y: ev.global.y };
      });
      app.stage.on("pointermove", (ev) => {
        if (!dragging) return;
        const c = camRef.current;
        c.pan = clampPan(
          {
            x: c.pan.x + (ev.global.x - last.x),
            y: c.pan.y + (ev.global.y - last.y),
          },
          boundsRef.current,
        );
        last = { x: ev.global.x, y: ev.global.y };
        world.position.set(
          app.screen.width / 2 + c.pan.x,
          app.screen.height / 2 - 40 + c.pan.y,
        );
      });
      const stop = () => (dragging = false);
      app.stage.on("pointerup", stop);
      app.stage.on("pointerupoutside", stop);

      app.ticker.add((tk) => {
        const tweens = tweensRef.current;
        for (const tw of tweens) {
          tw.t = Math.min(1, tw.t + (tk.deltaMS ?? 16) / tw.dur);
          const k = tw.t;
          if (tw.kind === "move" && tw.from && tw.to) {
            tw.obj.position.set(
              tw.from.x + (tw.to.x - tw.from.x) * k,
              tw.from.y + (tw.to.y - tw.from.y) * k,
            );
          } else if (tw.kind === "fade") {
            tw.obj.alpha = (tw.fromA ?? 0) + ((tw.toA ?? 1) - (tw.fromA ?? 0)) * k;
          }
          if (tw.t >= 1) tw.done?.();
        }
        tweensRef.current = tweens.filter((tw) => tw.t < 1);
      });
    })();

    return () => {
      cancelled = true;
      appRef.current = null;
      layersRef.current = null;
      nodeViews.clear();
      assetViews.clear();
      nodePos.clear();
      tweensRef.current = [];
      prevModelRef.current = undefined;
      app.destroy(true, { children: true });
    };
  }, []);

  // ── sync scene model → display objects (transition-only anim) ──
  useEffect(() => {
    const layers = layersRef.current;
    if (!layers) return;
    const preset: IsoPreset = scene?.camera.preset ?? "ISO_2_5D";
    const project = (x: number, y: number) => isoProject({ x, y }, preset);
    const posOf = (id: string) => {
      const l = layout.get(id);
      return l ? project(l.x, l.y) : undefined;
    };
    const nodeViews = nodeViewsRef.current;
    const assetViews = assetViewsRef.current;
    const nodePos = nodePosRef.current;

    // store projected positions for every node (edge/asset anchors)
    for (const n of model.nodes) {
      const p = posOf(n.nodeId);
      if (p) nodePos.set(n.nodeId, p);
    }

    // edges: rebuilt wholesale — tens of edges, cheap; line styles
    // join edge.kind → package edgeStyles (presentation, not data).
    layers.edges.removeChildren().forEach((c) => c.destroy());
    edgeMetaRef.current.clear();
    for (const e of model.edges) {
      const a = nodePos.get(e.from);
      const b = nodePos.get(e.to);
      if (!a || !b) continue; // unanchored edge — skip honestly
      const style = presentation?.edgeStyles[e.kind];
      const g = new Graphics()
        .moveTo(a.x, a.y)
        .lineTo(b.x, b.y)
        .stroke({
          color: style?.stroke ? hex(style.stroke) : EDGE_DEFAULT,
          width: style?.width ?? 1.5,
          alpha: style?.dashed ? 0.5 : 0.9,
        });
      g.eventMode = "static";
      g.cursor = "pointer";
      g.on("pointertap", () =>
        onSelectRef.current({
          kind: "edge",
          id: e.edgeId,
          label: e.label ?? e.kind,
          sourceRef: e.sourceRef,
        }),
      );
      edgeMetaRef.current.set(g, { from: e.from, to: e.to });
      layers.edges.addChild(g);
    }

    const t = diffScenes(prevModelRef.current, model);

    const mkNode = (n: SceneNode): Container => {
      const c = new Container();
      const l = layout.get(n.nodeId);
      const g = new Graphics();
      g.poly([0, -10, 9, 0, 0, 10, -9, 0], true)
        .fill(NODE_TINT[n.nodeType])
        .stroke({ color: 0x0d1210, width: 1 });
      const label = new Text({
        text: renderLabelTemplate(presentation?.nodeLabels[n.nodeType], n),
        style: { fontSize: 10, fill: TEXT, fontFamily: "monospace" },
      });
      label.anchor.set(0.5, 0);
      label.position.set(0, 13);
      c.addChild(g, label);
      c.eventMode = "static";
      c.cursor = "pointer";
      c.alpha = l?.bound === "fallback" ? FALLBACK_DIM + 0.35 : 1;
      c.on("pointertap", () =>
        onSelectRef.current({
          kind: "node",
          id: n.nodeId,
          label: n.label,
          sourceRef: n.sourceRef,
        }),
      );
      c.on("pointerover", () => (c.scale.set(1.15)));
      c.on("pointerout", () => (c.scale.set(1)));
      return c;
    };

    // node removals: fade out then destroy (confirmed → confirmed)
    for (const id of t.removedNodes) {
      const v = nodeViews.get(id);
      if (v) {
        tweensRef.current.push(
          newTween({
            kind: "fade",
            obj: v,
            fromA: v.alpha,
            toA: 0,
            done: () => v.destroy(),
          }),
        );
        nodeViews.delete(id);
      }
    }
    for (const n of model.nodes) {
      const p = nodePos.get(n.nodeId);
      if (!p) continue;
      let v = nodeViews.get(n.nodeId);
      if (!v) {
        v = mkNode(n);
        v.position.set(p.x, p.y);
        nodeViews.set(n.nodeId, v);
        if (t.addedNodes.includes(n.nodeId)) {
          v.alpha = 0;
          tweensRef.current.push(
            newTween({ kind: "fade", obj: v, fromA: 0, toA: 1 }),
          );
        }
        layers.nodes.addChild(v);
      } else if (v.x !== p.x || v.y !== p.y) {
        tweensRef.current.push(
          newTween({
            kind: "move",
            obj: v,
            from: { x: v.x, y: v.y },
            to: p,
          }),
        );
      }
    }

    // assets: token visuals — host moves tween BETWEEN confirmed
    // host positions (never an asserted intermediate fact).
    for (const id of t.removedAssets) {
      const v = assetViews.get(id);
      if (v) {
        tweensRef.current.push(
          newTween({
            kind: "fade",
            obj: v,
            fromA: v.alpha,
            toA: 0,
            done: () => v.destroy(),
          }),
        );
        assetViews.delete(id);
      }
    }
    const movedBy = new Map(t.movedAssets.map((m) => [m.assetId, m]));
    for (const a of model.assets) {
      const hostP = a.hostNodeId ? nodePos.get(a.hostNodeId) : undefined;
      const style = presentation?.assetStyles[a.kind];
      let v = assetViews.get(a.assetId);
      if (!v) {
        v = new Container();
        const g = new Graphics()
          .poly([0, -6, 6, 0, 0, 6, -6, 0], true)
          .fill(style?.tint ? hex(style.tint) : ASSET_TINT)
          .stroke({ color: 0x0d1210, width: 1 });
        v.addChild(g);
        v.eventMode = "static";
        v.cursor = "pointer";
        v.on("pointertap", () =>
          onSelectRef.current({
            kind: "asset",
            id: a.assetId,
            label: a.label,
            sourceRef: a.sourceRef,
          }),
        );
        v.position.set(hostP?.x ?? 0, hostP?.y ?? 0);
        v.alpha = 0;
        assetViews.set(a.assetId, v);
        tweensRef.current.push(
          newTween({ kind: "fade", obj: v, fromA: 0, toA: 1 }),
        );
        layers.assets.addChild(v);
      } else if (movedBy.has(a.assetId) && hostP) {
        // confirmed host A → confirmed host B, interpolated draw only
        tweensRef.current.push(
          newTween({
            kind: "move",
            obj: v,
            from: { x: v.x, y: v.y },
            to: hostP,
          }),
        );
      } else if (hostP && (v.x !== hostP.x || v.y !== hostP.y)) {
        v.position.set(hostP.x, hostP.y);
      }
    }

    prevModelRef.current = model;
  }, [model, layout, scene, presentation, ready]);

  // ── selection ring ─────────────────────────────────────────────
  useEffect(() => {
    const layers = layersRef.current;
    if (!layers) return;
    const ring = layers.ring;
    ring.clear();
    if (!selected) return;
    const p =
      selected.kind === "node"
        ? nodePosRef.current.get(selected.id)
        : selected.kind === "asset"
          ? (assetViewsRef.current.get(selected.id)?.position ?? undefined)
          : undefined;
    if (!p) return;
    ring
      .poly([0, -13, 12, 0, 0, 13, -12, 0], true)
      .stroke({ color: SELECT, width: 2, alpha: 0.9 });
    ring.position.set(p.x, p.y);
  }, [selected, model, ready]);

  // ── replay dim (activeIds) — dim, never hide ────────────────────
  // Refs hold imperative Pixi display objects; mutating their alpha is
  // the standard imperative-integration pattern, so the purity rule is
  // scoped-disabled at the two assignment sites.
  useEffect(() => {
    const layers = layersRef.current;
    if (!layers) return;
    for (const [id, v] of nodeViewsRef.current) {
      const dim = activeIds ? (activeIds.has(id) ? 1 : 0.28) : 1;
      // eslint-disable-next-line react-hooks/immutability
      (v.children[0] as Graphics).alpha = dim;
    }
    for (const [g, ends] of edgeMetaRef.current) {
      // eslint-disable-next-line react-hooks/immutability
      g.alpha = activeIds
        ? activeIds.has(ends.from) && activeIds.has(ends.to)
          ? 1
          : 0.25
        : 1;
    }
    for (const [id, v] of assetViewsRef.current) {
      // eslint-disable-next-line react-hooks/immutability
      v.alpha = activeIds ? (activeIds.has(id) ? 1 : 0.28) : 1;
    }
  }, [activeIds, model, ready]);

  const resetCamera = () => {
    const app = appRef.current;
    const layers = layersRef.current;
    if (!app || !layers) return;
    camRef.current = { zoom: 1, pan: { x: 0, y: 0 } };
    layers.world.scale.set(1);
    layers.world.position.set(
      app.screen.width / 2,
      app.screen.height / 2 - 40,
    );
  };

  const focusSelected = () => {
    const app = appRef.current;
    const layers = layersRef.current;
    const sel = selectedRef.current;
    if (!app || !layers || !sel) return;
    const p =
      sel.kind === "node"
        ? nodePosRef.current.get(sel.id)
        : sel.kind === "asset"
          ? (assetViewsRef.current.get(sel.id)?.position ?? undefined)
          : undefined;
    if (!p) return;
    const c = camRef.current;
    c.pan = clampPan(
      { x: -p.x * c.zoom, y: -p.y * c.zoom },
      boundsRef.current,
    );
    layers.world.position.set(
      app.screen.width / 2 + c.pan.x,
      app.screen.height / 2 - 40 + c.pan.y,
    );
  };

  return (
    <div className="relative">
      <div
        ref={hostRef}
        data-testid="scene-canvas"
        role="img"
        aria-label={`Map scene — ${model.nodes.length} nodes, ${model.edges.length} edges, ${model.assets.length} assets; same data as text list below`}
        {...(describedBy ? { "aria-describedby": describedBy } : {})}
        className="h-[420px] w-full overflow-hidden rounded-lg border border-line bg-bg"
      />
      <div className="absolute right-2 top-2 flex gap-1">
        <button
          type="button"
          onClick={focusSelected}
          disabled={!selected}
          className="rounded border border-line bg-panel px-2 py-1 font-mono text-[10px] text-dim hover:text-ink disabled:opacity-40"
        >
          focus
        </button>
        <button
          type="button"
          onClick={resetCamera}
          className="rounded border border-line bg-panel px-2 py-1 font-mono text-[10px] text-dim hover:text-ink"
        >
          reset
        </button>
      </div>
      <div className="pointer-events-none absolute bottom-2 left-2 font-mono text-[10px] text-faint">
        drag to pan · scroll to zoom (bounded) · tap to select — same
        data as text list below (keyboard/AT)
      </div>
    </div>
  );
}
