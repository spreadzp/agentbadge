"use client";

/**
 * Mounted map view — the shell's mounted surface for 268-01: ViewContext
 * through the tree, snapshot-versioned polling of the map's published
 * process cards, scene region as an honest placeholder (the 2.5D
 * renderer lands in 268-04 — the mount is real, the canvas is not
 * faked). Empty/error conditions resolve to distinct StateScreens.
 */
import { z } from "zod";
import { useSnapshotPoll } from "./poll";
import { ViewContextProvider, useViewContext } from "./view-context";
import { SnapshotStamp } from "./snapshot-stamp";
import { ProcessCard } from "./process-card";
import { EmptyStateScreen, ErrorStateScreen } from "./state-screen";
import type { MountResult } from "@/lib/mount";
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

/** Scene region — honest mount placeholder. The coordinate space and
 *  interpretation are real mount data; the canvas renderer is declared
 *  as pending (268-04), never faked with a decorative graphic. */
function SceneRegion({ mount }: { mount: Extract<MountResult, { ok: true }> }) {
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
          {mount.manifest.contentInterpretation}
        </span>
      </div>
      <p className="mt-4 text-sm leading-relaxed text-dim">
        Map mounted — adapter{" "}
        <code className="text-link">{mount.adapterId}</code>, shell api{" "}
        <code className="text-link">{mount.compat.shellApiVersion}</code>,
        schema <code className="text-link">{mount.compat.schemaVersion}</code>.
        The canvas renderer arrives in 268-04; processes are listed below
        as the scene&apos;s published objects.
      </p>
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

export function MapViewClient({
  world,
  mount,
  context,
  initial,
}: {
  world: WorldView;
  mount: Extract<MountResult, { ok: true }>;
  context: ViewContext;
  initial: ExplorerEnvelope<ProcessesData>;
}) {
  const state = useSnapshotPoll(
    `/maps/${encodeURIComponent(mount.manifest.ref.mapId)}/processes`,
    processesSchema,
    initial,
  );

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
            {mount.manifest.ref.mapId}
            <span className="ml-2 font-mono text-[11px] font-normal text-faint">
              v{mount.manifest.ref.version}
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

      <SceneRegion mount={mount} />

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
