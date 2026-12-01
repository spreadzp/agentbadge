import { Suspense } from "react";
import { connection } from "next/server";
import { ExplorerApiError } from "@/lib/api";
import { ssrProcess, ssrWorld, ssrWorlds } from "@/lib/api-server";
import { ProcessView } from "@/components/process-view";
import { ErrorStateScreen } from "@/components/state-screen";
import { LoadingPanel } from "@/components/loading";
import type { ExplorerViewMode } from "@/lib/contract";

/** Which world-view mode does this process's surface present? A
 *  process maps to a world via a published map serving its
 *  sourceRef.type. Exactly one candidate → that world's mode.
 *  Ambiguous or none → undefined (the banner says "unspecified",
 *  never implies LIVE by omission — 268-08 audit H-2). */
async function viewModeForSourceType(
  sourceType: string,
): Promise<ExplorerViewMode | undefined> {
  try {
    const worlds = (await ssrWorlds()).data.worlds;
    const modes = new Set<ExplorerViewMode>();
    for (const w of worlds) {
      const { maps } = (await ssrWorld(w.worldViewId)).data;
      if (maps.some((m) => m.servedSourceTypes.includes(sourceType as never))) {
        modes.add(w.mode);
      }
    }
    return modes.size === 1 ? [...modes][0] : undefined;
  } catch {
    return undefined;
  }
}

async function ProcessInner({ params }: { params: Promise<{ id: string }> }) {
  // Request-time render (268-09 finding) — canonical detail streams
  // per request, never a build-time snapshot.
  await connection();
  const { id } = await params;
  let env;
  try {
    env = await ssrProcess(id);
  } catch (err) {
    const code = err instanceof ExplorerApiError ? err.code : "UNAVAILABLE";
    return (
      <ErrorStateScreen
        code={code}
        detail={
          err instanceof ExplorerApiError && err.code === "CONTRACT_DRIFT"
            ? undefined
            : err instanceof Error
              ? err.message
              : undefined
        }
      />
    );
  }
  const viewMode = await viewModeForSourceType(env.data.process.sourceRef.type);
  return (
    <ProcessView
      process={env.data.process}
      snapshot={env.snapshot}
      viewMode={viewMode}
    />
  );
}

export default function ProcessPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <Suspense fallback={<LoadingPanel label="process" />}>
      <ProcessInner params={params} />
    </Suspense>
  );
}
