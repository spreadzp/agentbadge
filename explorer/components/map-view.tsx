"use client";

/**
 * Mounted map view — the shell's mounted surface. ViewContext through
 * the tree, snapshot-versioned polling of the map's published process
 * cards, scene region = real canvas (268-04): Pixi renders the
 * adapter's SceneModel with bounded camera + selection + display-only
 * filters; an entity list under it is the accessible alternative
 * (G44) — same model, no canvas needed.
 */
import { useMemo, useState } from "react";
import { z } from "zod";
import { useSnapshotPoll } from "./poll";
import { ViewContextProvider, useViewContext } from "./view-context";
import { SnapshotStamp } from "./snapshot-stamp";
import { TrustBanner } from "./trust-banner";
import { ProcessCard } from "./process-card";
import { EmptyStateScreen, ErrorStateScreen } from "./state-screen";
import { SceneCanvas, type SceneEntityRef } from "./scene-canvas";
import type { MountResult } from "@/lib/mount";
import { resolveAdapter } from "@/lib/adapter-registry";
import { runAdapter, type AdapterRun } from "@/lib/adapter";
import { filterModel, layoutNodes } from "@/lib/iso";
import type { ExplorerProcess } from "@/lib/contract";
import { SCENE_NODE_TYPES, type SceneNodeType } from "@/lib/scene-model";
import {
  ExplorerProcessSchema,
  type ExplorerEnvelope,
  type ViewContext,
  type WorldView,
} from "@/lib/contract";

const processesSchema = z.object({
  processes: z.array(ExplorerProcessSchema),
  nextCursor: z.string().optional(),
  unavailableProcessIds: z.array(z.string()).optional(),
  state: z.string().optional(),
});
type ProcessesData = z.infer<typeof processesSchema>;

type Mounted = Extract<MountResult, { ok: true }>;

/** Scene region — canvas + filters + accessible entity list.
 *  Adapter failures render as an honest error inside the region —
 *  never a silent empty scene. */
function SceneRegion({
  mount,
  scene,
}: {
  mount: Mounted;
  scene?: AdapterRun;
}) {
  const ctx = useViewContext();
  const [selected, setSelected] = useState<SceneEntityRef | null>(null);
  const [typeFilter, setTypeFilter] = useState<ReadonlySet<SceneNodeType>>(
    new Set(),
  );
  const [query, setQuery] = useState("");

  const model = scene?.ok ? scene.model : undefined;
  const filtered = useMemo(
    () =>
      model ? filterModel(model, { nodeTypes: typeFilter, query }) : undefined,
    [model, typeFilter, query],
  );
  const layout = useMemo(
    () => (filtered ? layoutNodes(filtered.nodes, mount.scene?.positions) : new Map()),
    [filtered, mount.scene],
  );

  const presentTypes = useMemo(
    () =>
      new Set(
        (model?.nodes ?? []).map((n) => n.nodeType as SceneNodeType),
      ),
    [model],
  );

  return (
    <section
      aria-label="Map scene"
      className="rounded-xl border border-line bg-panel/50 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
          scene · {mount.manifest.coordinateSpace.id}
        </span>
        <span className="font-mono text-[11px] text-faint">
          {mount.manifest.coordinateSpace.type} ·{" "}
          {mount.manifest.coordinateSpace.contentInterpretation}
        </span>
      </div>

      {scene === undefined ? (
        <div className="mt-4 rounded-lg border border-warn/40 bg-warn-soft p-4 font-mono text-[11px] text-warn">
          no adapter registered for {mount.adapterId} — scene withheld,
          processes below are canonical
        </div>
      ) : !scene.ok ? (
        <div className="mt-4 rounded-lg border border-warn/40 bg-warn-soft p-4 font-mono text-[11px] text-warn">
          adapter {mount.adapterId} refused: {scene.error.code} —{" "}
          {scene.error.message}. Scene withheld; processes below are
          canonical.
        </div>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {SCENE_NODE_TYPES.filter((t) => presentTypes.has(t)).map(
              (t) => {
                const active = typeFilter.size === 0 || typeFilter.has(t);
                return (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={typeFilter.has(t)}
                    onClick={() =>
                      setTypeFilter((prev) => {
                        const next = new Set(prev);
                        if (next.has(t)) next.delete(t);
                        else next.add(t);
                        return next;
                      })
                    }
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                      active
                        ? "border-line text-dim"
                        : "border-line/50 text-faint line-through"
                    }`}
                  >
                    {t}
                  </button>
                );
              },
            )}
            {presentTypes.size > 0 ? (
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="filter entities…"
                aria-label="Filter scene entities"
                className="ml-auto w-44 rounded border border-line bg-panel px-2 py-0.5 font-mono text-[11px] text-ink placeholder:text-faint"
              />
            ) : null}
          </div>

          <div className="mt-3">
            <SceneCanvas
              model={filtered!}
              layout={layout}
              {...(mount.scene ? { scene: mount.scene } : {})}
              {...(mount.presentation
                ? { presentation: mount.presentation }
                : {})}
              selected={selected}
              onSelect={setSelected}
              describedBy="scene-entity-list"
            />
          </div>

          {selected ? (
            <div
              aria-live="polite"
              className="mt-3 flex items-center justify-between rounded-lg border border-line bg-bg px-3 py-2"
            >
              <div className="font-mono text-[11px] text-dim">
                {selected.kind}{" "}
                <span className="text-ink">{selected.label}</span> ·{" "}
                <span className="text-faint">
                  {selected.sourceRef.type}:{selected.sourceRef.id}
                </span>
                {selected.kind === "node" &&
                selected.id.startsWith("proc:") ? (
                  <>
                    {" "}
                    ·{" "}
                    <a
                      href={`/processes/${encodeURIComponent(selected.id.slice(5))}`}
                      className="text-link hover:underline"
                    >
                      open detail →
                    </a>
                  </>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="font-mono text-[10px] text-faint hover:text-ink"
              >
                deselect
              </button>
            </div>
          ) : null}

          {/* Accessible alternative (G44/D-266-29) — same scene model,
              list form; keyboard+AT reach every entity canvas shows. */}
          <details className="mt-3" id="scene-entity-list">
            <summary className="cursor-pointer font-mono text-[11px] text-faint hover:text-dim">
              {filtered!.nodes.length} nodes · {filtered!.edges.length}{" "}
              edges · {filtered!.assets.length} assets — accessible
              entity list
            </summary>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-dim">
              {filtered!.nodes.map((n) => (
                <li key={n.nodeId}>
                  <button
                    type="button"
                    onClick={() =>
                      setSelected({
                        kind: "node",
                        id: n.nodeId,
                        label: n.label,
                        sourceRef: n.sourceRef,
                      })
                    }
                    className="hover:text-ink"
                  >
                    {n.nodeType} · {n.label} ·{" "}
                    {n.sourceRef.type}:{n.sourceRef.id}
                  </button>
                </li>
              ))}
              {filtered!.edges.map((e) => (
                <li key={e.edgeId} className="text-faint">
                  edge · {e.kind} · {e.from} → {e.to}
                </li>
              ))}
              {filtered!.assets.map((a) => (
                <li key={a.assetId} className="text-faint">
                  asset · {a.kind} · {a.label} ·{" "}
                  {a.sourceRef.type}:{a.sourceRef.id}
                </li>
              ))}
              {filtered!.nodes.length === 0 &&
              filtered!.edges.length === 0 &&
              filtered!.assets.length === 0 ? (
                <li className="text-faint">
                  scene model is empty — the adapter returned no
                  entities for this snapshot
                </li>
              ) : null}
            </ul>
          </details>
        </>
      )}

      <div className="mt-3 font-mono text-[11px] text-faint">
        mounted via {mount.via} · adapter {mount.adapterId} · view{" "}
        {ctx.viewMode} · reality {ctx.reality} · env {ctx.environment} ·
        mode {ctx.operatingMode}
      </div>
    </section>
  );
}

function ProcessList() {
  return (
    <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
      published processes
    </span>
  );
}

/** Run the mounted adapter under the contract guards — shared by the
 *  published-map view and the registered-package surface. */
function useSceneModel(
  mount: Mounted,
  context: ViewContext,
  cards: readonly ExplorerProcess[],
): AdapterRun | undefined {
  return useMemo(() => {
    const adapter = resolveAdapter(mount.adapterId);
    if (!adapter) return undefined;
    return runAdapter(adapter, { kind: "process-cards", cards }, context);
  }, [mount.adapterId, cards, context]);
}

export function MapViewClient({
  world,
  mount,
  context,
  initial,
}: {
  world: WorldView;
  mount: Mounted;
  context: ViewContext;
  initial: ExplorerEnvelope<ProcessesData>;
}) {
  const state = useSnapshotPoll(
    `/maps/${encodeURIComponent(mount.manifest.mapId)}/processes`,
    processesSchema,
    initial,
  );

  const scene = useSceneModel(mount, context, state.data.processes);

  const semantic = state.data.state;
  const isEmpty =
    semantic === "EMPTY_WORLD" || semantic === "NO_PUBLIC_PROCESSES";

  return (
    <ViewContextProvider context={context}>
      {/* Mandatory trust chrome — shell element, outside package
          content; the package cannot alter or suppress it (G52). */}
      <TrustBanner axes={context} />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
            {world.label}
          </div>
          <h1 className="mt-1 text-xl font-semibold text-ink">
            {mount.manifest.mapId}
            <span className="ml-2 font-mono text-[11px] font-normal text-faint">
              v{mount.manifest.version}
            </span>
          </h1>
        </div>
        <SnapshotStamp snapshot={state.snapshot} />
      </div>

      {state.error ? (
        <div className="mb-4">
          <ErrorStateScreen code="DATA_UNAVAILABLE" detail={state.error} />
        </div>
      ) : null}

      <SceneRegion mount={mount} scene={scene} />

      <section aria-label="Published processes" className="mt-6">
        <ProcessList />
        {isEmpty ? (
          <div className="mt-3">
            <EmptyStateScreen
              state={semantic as "EMPTY_WORLD" | "NO_PUBLIC_PROCESSES"}
            />
          </div>
        ) : state.data.processes.length === 0 && !state.error ? (
          <p className="mt-3 font-mono text-[12px] text-faint">loading…</p>
        ) : (
          <ul className="mt-3 grid gap-3 sm:grid-cols-2">
            {state.data.processes.map((p) => (
              <li key={p.processId}>
                <ProcessCard process={p} />
              </li>
            ))}
          </ul>
        )}
        {state.data.unavailableProcessIds?.length ? (
          <p className="mt-3 font-mono text-[11px] text-warn">
            {state.data.unavailableProcessIds.length} published process(es)
            could not be read right now — surfaced, never silently dropped.
          </p>
        ) : null}
      </section>
    </ViewContextProvider>
  );
}

/** A registered package that mounts but is not published to any
 *  world — the mount is real and shown; the non-publication is
 *  stated honestly (no fabricated world, no fake process list). */
export function MountedPackageView({
  mount,
  context,
}: {
  mount: Mounted;
  context: ViewContext;
}) {
  const scene = useSceneModel(mount, context, []);
  return (
    <ViewContextProvider context={context}>
      {/* Fixture data always carries the reference strip — the banner
          itself renders "REFERENCE / TEST DATA" when dataOrigin is
          FIXTURE (268-07, mandatory marking). */}
      <TrustBanner
        axes={{
          ...context,
          ...(mount.manifest.dataOrigin
            ? { dataOrigin: mount.manifest.dataOrigin }
            : {}),
        }}
      />
      <div className="mb-4">
        <div className="font-mono text-[11px] uppercase tracking-[0.2em] text-dim">
          registered package
        </div>
        <h1 className="mt-1 text-xl font-semibold text-ink">
          {mount.manifest.title ?? mount.manifest.mapId}
          <span className="ml-2 font-mono text-[11px] font-normal text-faint">
            {mount.manifest.mapId} · v{mount.manifest.version}
          </span>
        </h1>
        {mount.manifest.description ? (
          <p className="mt-1 max-w-lg text-sm text-dim">
            {mount.manifest.description}
          </p>
        ) : null}
      </div>

      <SceneRegion mount={mount} scene={scene} />

      <p className="mt-4 rounded-lg border border-line bg-panel px-4 py-3 font-mono text-[11px] leading-relaxed text-faint">
        package mounts cleanly through the full pipeline — not published
        to any world view, so there are no processes to poll. This is a
        registered-package surface (reference/test), not an empty map.
      </p>
    </ViewContextProvider>
  );
}
