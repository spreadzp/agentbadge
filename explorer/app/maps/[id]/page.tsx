import { Suspense } from "react";
import { connection } from "next/server";
import { ExplorerApiError } from "@/lib/api";
import { ssrMap, ssrMapProcesses, ssrWorlds } from "@/lib/api-server";
import { mountMap } from "@/lib/mount-package";
import { viewContextFor } from "@/lib/view-context";
import { MapViewClient, MountedPackageView } from "@/components/map-view";
import { MountErrorScreen, ErrorStateScreen } from "@/components/state-screen";
import { LoadingPanel } from "@/components/loading";

/**
 * /maps/:id — the mounted-map page. Mount happens server-side (the
 * mount contract's compat matrix runs before any pixel): a refused
 * mount renders the typed MountError screen — never a white scene.
 * 268-02: mountMap is registry-first (package pipeline) with the
 * API-descriptor path as fallback for platform-served maps.
 */
async function MapInner({ params }: { params: Promise<{ id: string }> }) {
  // Request-time render (268-09 finding) — mount+world+processes
  // resolve against live upstream; nothing may bake into static HTML.
  await connection();
  const { id } = await params;

  const mount = await mountMap(id, {
    fetchDescriptor: async (mapId) => {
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
    },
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
      w.mapIds.includes(mount.manifest.mapId),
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
    // A registered package the platform never published to a world:
    // the mount is real and shown, the non-publication is stated —
    // not dressed up as an empty map (reference/test surface, 268-07).
    if (mount.via === "package") {
      const context = viewContextFor({
        viewMode: "RECORDED",
        map: mount.manifest,
      });
      return <MountedPackageView mount={mount} context={context} />;
    }
    return (
      <ErrorStateScreen
        code="NOT_FOUND"
        detail={`no world view declares map ${mount.manifest.mapId}`}
      />
    );
  }

  let initial;
  let loadErr: { code: string; detail?: string } | null = null;
  try {
    initial = await ssrMapProcesses(id);
  } catch (err) {
    // CONTRACT_DRIFT keeps a generic message — raw schema paths are
    // upstream internals, not public detail (268-08 audit M-7).
    loadErr = {
      code: err instanceof ExplorerApiError ? err.code : "UNAVAILABLE",
      detail:
        err instanceof ExplorerApiError && err.code === "CONTRACT_DRIFT"
          ? undefined
          : err instanceof Error
            ? err.message
            : undefined,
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

  return <MapViewClient world={world} mount={mount} initial={initial} />;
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
