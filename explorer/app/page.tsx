import { Suspense } from "react";
import { ssrWorld, ssrWorlds } from "@/lib/api-server";
import { WorldIndex } from "@/components/world-index";
import { ErrorStateScreen } from "@/components/state-screen";
import { LoadingPanel } from "@/components/loading";
import { ExplorerApiError } from "@/lib/api";
import type { ExplorerMapDescriptor } from "@/lib/contract";

async function WorldsInner() {
  let env;
  try {
    env = await ssrWorlds();
  } catch (err) {
    const code = err instanceof ExplorerApiError ? err.code : "UNAVAILABLE";
    return (
      <ErrorStateScreen
        code={code}
        detail={err instanceof Error ? err.message : undefined}
      />
    );
  }
  const mapsByWorld = new Map<string, ExplorerMapDescriptor[]>();
  for (const w of env.data.worlds) {
    try {
      const detail = await ssrWorld(w.worldViewId);
      mapsByWorld.set(w.worldViewId, detail.data.maps);
    } catch {
      mapsByWorld.set(w.worldViewId, []);
    }
  }
  return (
    <WorldIndex
      worlds={env.data.worlds}
      mapsByWorld={mapsByWorld}
      snapshot={env.snapshot}
    />
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<LoadingPanel label="worlds" />}>
      <WorldsInner />
    </Suspense>
  );
}
