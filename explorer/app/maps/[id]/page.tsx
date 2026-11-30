import { Suspense } from "react";
import { ExplorerApiError } from "@/lib/api";
import { ssrMap, ssrMapProcesses, ssrWorlds } from "@/lib/api-server";
import { mountMap } from "@/lib/mount";
import { viewContextFor } from "@/lib/view-context";
import { MapViewClient } from "@/components/map-view";
import { MountErrorScreen, ErrorStateScreen } from "@/components/state-screen";
import { LoadingPanel } from "@/components/loading";

/**
 * /maps/:id — the mounted-map page. Mount happens server-side (the
 * mount contract's compat matrix runs before any pixel): a refused
 * mount renders the typed MountError screen — never a white scene.
 */
async function MapInner({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const mount = await mountMap(id, async (mapId) => {
    try {
      return (await ssrMap(mapId)).data;
    } catch (err) {
      if (err instanceof ExplorerApiError && err.code === "NOT_FOUND") {
        throw Object.assign(new Error(`unknown map ${mapId}`), {
          code: "NOT_FOUND",
        });
      }
      throw err;
    }
  });
  if (!mount.ok) {
    return <MountErrorScreen reason={mount.reason} detail={mount.message} />;
  }

  // World context: the map's parent WorldView carries the viewMode —
  // one mechanism for LIVE/RECORDED (D-266-23). A fetch failure here
  // is an honest error, not a 404 (the map itself mounted fine).
  let world;
  try {
    const worlds = await ssrWorlds();
    world = worlds.data.worlds.find((w) =>
      w.mapIds.includes(mount.manifest.ref.mapId),
    );
  } catch (err) {
    return (
      <ErrorStateScreen
        code={err instanceof ExplorerApiError ? err.code : "UNAVAILABLE"}
        detail="map mounted, but the world view could not be read"
      />
    );
  }
  if (!world) {
    return (
      <ErrorStateScreen
        code="NOT_FOUND"
        detail={`no world view declares map ${mount.manifest.ref.mapId}`}
      />
    );
  }

  let initial;
  let loadErr: { code: string; detail?: string } | null = null;
  try {
    initial = await ssrMapProcesses(id);
  } catch (err) {
    loadErr = {
      code: err instanceof ExplorerApiError ? err.code : "UNAVAILABLE",
      detail: err instanceof Error ? err.message : undefined,
    };
  }
  if (!initial) {
    return (
      <ErrorStateScreen
        code={loadErr?.code ?? "UNAVAILABLE"}
        detail={loadErr?.detail}
      />
    );
  }

  const context = viewContextFor({
    viewMode: world.mode,
    map: mount.manifest,
    sample: initial.data.processes[0],
  });

  return (
    <MapViewClient
      world={world}
      mount={mount}
      context={context}
      initial={initial}
    />
  );
}

export default function MapPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <Suspense fallback={<LoadingPanel label="map" />}>
      <MapInner params={params} />
    </Suspense>
  );
}
