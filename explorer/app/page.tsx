import { Suspense } from "react";
import { connection } from "next/server";
import { ssrWorld, ssrWorlds } from "@/lib/api-server";
import { WorldIndex } from "@/components/world-index";
import { ErrorStateScreen } from "@/components/state-screen";
import { LoadingPanel } from "@/components/loading";
import { ExplorerApiError } from "@/lib/api";
import type { ExplorerMapDescriptor } from "@/lib/contract";

async function WorldsInner() {
  // Request-time render, always (268-09 finding): a build-time
  // prerender once baked a "Source unavailable" screen into static
  // HTML because apiBase() threw before the no-store fetch could
  // mark the subtree dynamic. `connection()` is the Cache-Components
  // contract for "this subtree reads live upstream truth".
  await connection();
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
  const failedWorlds = new Set<string>();
  for (const w of env.data.worlds) {
    try {
      const detail = await ssrWorld(w.worldViewId);
      mapsByWorld.set(w.worldViewId, detail.data.maps);
    } catch {
      // 268-08 audit M-7: a failed per-world fetch is NOT an empty
      // world — surface it as an honest fetch failure on the card.
      failedWorlds.add(w.worldViewId);
    }
  }
  return (
    <WorldIndex
      worlds={env.data.worlds}
      mapsByWorld={mapsByWorld}
      failedWorlds={failedWorlds}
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
