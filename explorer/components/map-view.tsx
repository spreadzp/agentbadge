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
import { viewContextFor } from "@/lib/view-context";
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
import { layoutNodes, matchScene } from "@/lib/iso";
import type { ExplorerProcess } from "@/lib/contract";
import { SCENE_NODE_TYPES, type SceneNodeType } from "@/lib/scene-model";
import { bannerAxesFor } from "@/lib/trust-chrome";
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
  // Filters DIM, never remove (268-08 M-2): the canvas and the
  // accessible list always carry the full canonical model; only the
  // dim channel marks non-matches.
  const match = useMemo(
    () =>
      model ? matchScene(model, { nodeTypes: typeFilter, query }) : undefined,
    [model, typeFilter, query],
  );
  const layout = useMemo(
    () => (model ? layoutNodes(model.nodes, mount.scene?.positions) : new Map()),
    [model, mount.scene],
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
              model={model!}
              layout={layout}
              activeIds={match?.filtering ? match.activeIds : undefined}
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

          {/* Accessible alternative (G44/D-266-29) — always-visible
              list form of the SAME model; filters dim, never remove
              (268-08 M-2), so the text view stays canonically complete. */}
          <div className="mt-3" id="scene-entity-list">
            <div className="font-mono text-[11px] text-faint">
              {match?.filtering
                ? `matching ${match.nodeIds.size} of ${model!.nodes.length} nodes · ` +
                  `${match.edgeIds.size} of ${model!.edges.length} edges · ` +
                  `${match.assetIds.size} of ${model!.assets.length} assets`
                : `${model!.nodes.length} nodes · ${model!.edges.length} edges · ${model!.assets.length} assets`}
              {" — "}accessible entity list (filters dim, never hide)
            </div>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-dim">
              {model!.nodes.map((n) => {
                const lit = !match?.filtering || match.nodeIds.has(n.nodeId);
                return (
                  <li key={n.nodeId} className={lit ? "" : "opacity-40"}>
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
                );
              })}
              {model!.edges.map((e) => (
                <li
                  key={e.edgeId}
                  className={
                    match?.filtering && !match.edgeIds.has(e.edgeId)
                      ? "text-faint opacity-40"
                      : "text-faint"
                  }
                >
                  edge · {e.kind} · {e.from} → {e.to}
                </li>
              ))}
              {model!.assets.map((a) => (
                <li
                  key={a.assetId}
                  className={
                    match?.filtering && !match.assetIds.has(a.assetId)
                      ? "text-faint opacity-40"
                      : "text-faint"
                  }
                >
                  asset · {a.kind} · {a.label} ·{" "}
                  {a.sourceRef.type}:{a.sourceRef.id}
                </li>
              ))}
              {model!.nodes.length === 0 &&
              model!.edges.length === 0 &&
              model!.assets.length === 0 ? (
                <li className="text-faint">
                  scene model is empty — the adapter returned no
                  entities for this snapshot
                </li>
              ) : match?.filtering && match.activeIds.size === 0 ? (
                <li className="text-faint">
                  no entities match the current filters — the canonical
                  model above is unaffected
                </li>
              ) : null}
            </ul>
          </div>
        </>
      )}

      <div className="mt-3 font-mono text-[11px] text-faint">
        mounted via {mount.via} · adapter {mount.adapterId} · view{" "}
        {ctx.viewMode} — trust axes shown in the banner above, not
        repeated here (268-08: defaults were invented facts)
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
  initial,
}: {
  world: WorldView;
  mount: Mounted;
  initial: ExplorerEnvelope<ProcessesData>;
}) {
  const state = useSnapshotPoll(
    `/maps/${encodeURIComponent(mount.manifest.mapId)}/processes`,
    processesSchema,
    initial,
  );

  // Context + banner axes recompute from LIVE data on every poll —
  // the banner can never freeze a LIVE line over flipped cards, and
  // it shows UNKNOWN/MIXED rather than invented defaults (268-08 H-3).
  const context = useMemo(
    () =>
      viewContextFor({
        viewMode: world.mode,
        map: mount.manifest,
        sample: state.data.processes[0],
      }),
    [world.mode, mount.manifest, state.data.processes],
  );
  const axes = useMemo(
    () =>
      bannerAxesFor(state.data.processes, {
        viewMode: world.mode,
        // Manifest marking flows through to the banner on EVERY mount
        // path — the FIXTURE strip cannot be dropped on a published
        // map (268-08 H-1).
        ...(mount.manifest.dataOrigin
          ? { dataOrigin: mount.manifest.dataOrigin }
          : {}),
      }),
    [state.data.processes, world.mode, mount.manifest.dataOrigin],
  );

  const scene = useSceneModel(mount, context, state.data.processes);

  const semantic = state.data.state;
  // An "empty" semantic marker over a non-empty card list is
  // contradictory upstream data — the canonical cards win and the
  // contradiction is surfaced, never silently shown as empty
  // (268-08 audit M-7).
  const contradictory =
    (semantic === "EMPTY_WORLD" || semantic === "NO_PUBLIC_PROCESSES") &&
    state.data.processes.length > 0;
  const isEmpty =
    !contradictory &&
    (semantic === "EMPTY_WORLD" || semantic === "NO_PUBLIC_PROCESSES");

  return (
    <ViewContextProvider context={context}>
      {/* Mandatory trust chrome — shell element, outside package
          content; the package cannot alter or suppress it (G52). */}
      <TrustBanner axes={axes} />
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
        {contradictory ? (
          <p className="mt-3 font-mono text-[11px] text-warn">
            upstream marker says {semantic} but returned{" "}
            {state.data.processes.length} process(es) — showing the
            canonical cards; the contradiction is surfaced, not hidden.
          </p>
        ) : null}
        {isEmpty ? (
          <div className="mt-3">
            <EmptyStateScreen
              state={semantic as "EMPTY_WORLD" | "NO_PUBLIC_PROCESSES"}
            />
          </div>
        ) : state.data.processes.length === 0 && !state.error ? (
          <p className="mt-3 font-mono text-[12px] text-faint">
            no processes in this snapshot and no state marker — the
            source returned an empty result set
          </p>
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
      {/* No published objects → axes are honestly UNKNOWN; the
          FIXTURE mark (adapter-derived) plus the REFERENCE strip do
          the marking — never invented LIVE/PHYSICAL chips on a test
          surface (268-08 H-1/H-3). */}
      <TrustBanner
        axes={bannerAxesFor([], {
          viewMode: context.viewMode,
          ...(mount.manifest.dataOrigin
            ? { dataOrigin: mount.manifest.dataOrigin }
            : {}),
        })}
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
