"use client";

/**
 * Mounted map view — the shell's mounted surface. ViewContext through
 * the tree, snapshot-versioned polling of the map's published process
 * cards, scene region showing real mount data: coordinate space,
 * interpretation, package scene config, and the adapter's SceneModel
 * (268-03 — the transform runs here on every poll refresh). The
 * canvas renderer lands in 268-04 — declared as pending, never faked.
 */
import { useMemo } from "react";
import { z } from "zod";
import { useSnapshotPoll } from "./poll";
import { ViewContextProvider, useViewContext } from "./view-context";
import { SnapshotStamp } from "./snapshot-stamp";
import { ProcessCard } from "./process-card";
import { EmptyStateScreen, ErrorStateScreen } from "./state-screen";
import type { MountResult } from "@/lib/mount";
import { resolveAdapter } from "@/lib/adapter-registry";
import { runAdapter, type AdapterRun } from "@/lib/adapter";
import type { ExplorerProcess } from "@/lib/contract";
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

/** Scene region — honest mount surface. Mount data, package scene
 *  config, and the adapter's transform output are real; the canvas
 *  renderer is pending (268-04). Adapter failures render as an
 *  honest error inside the region — never a silent empty scene. */
function SceneRegion({
  mount,
  scene,
}: {
  mount: Mounted;
  scene?: AdapterRun;
}) {
  const ctx = useViewContext();
  return (
    <section
      aria-label="Map scene"
      className="rounded-xl border border-dashed border-line bg-panel/50 p-6"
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
      <p className="mt-4 text-sm leading-relaxed text-dim">
        Map mounted via{" "}
        <code className="text-link">{mount.via}</code> — adapter{" "}
        <code className="text-link">{mount.adapterId}</code>, shell api{" "}
        <code className="text-link">{mount.compat.shellApiVersion}</code>,
        schema <code className="text-link">{mount.compat.schemaVersion}</code>.
        The canvas renderer arrives in 268-04.
      </p>
      {mount.scene ? (
        <div className="mt-3 font-mono text-[11px] text-faint">
          package scene · camera {mount.scene.camera.preset} · theme{" "}
          {mount.scene.visualTheme} · {mount.scene.positions.length}{" "}
          curated slots
        </div>
      ) : null}
      {scene === undefined ? (
        <div className="mt-3 font-mono text-[11px] text-warn">
          no adapter registered for {mount.adapterId} — scene withheld,
          processes below are canonical
        </div>
      ) : scene.ok ? (
        <div className="mt-3 font-mono text-[11px] text-faint">
          scene model · {scene.model.nodes.length} nodes ·{" "}
          {scene.model.edges.length} edges · {scene.model.assets.length}{" "}
          assets — all sourceRef-bound to canonical ids
        </div>
      ) : (
        <div className="mt-3 font-mono text-[11px] text-warn">
          adapter {mount.adapterId} refused: {scene.error.code} —{" "}
          {scene.error.message}. Scene withheld; processes below are
          canonical.
        </div>
      )}
      <div className="mt-3 font-mono text-[11px] text-faint">
        view {ctx.viewMode} · reality {ctx.reality} · env {ctx.environment} ·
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
