import { Suspense } from "react";
import { ExplorerApiError } from "@/lib/api";
import { ssrProcess } from "@/lib/api-server";
import { ProcessView } from "@/components/process-view";
import { ErrorStateScreen } from "@/components/state-screen";
import { LoadingPanel } from "@/components/loading";

async function ProcessInner({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let env;
  try {
    env = await ssrProcess(id);
  } catch (err) {
    const code = err instanceof ExplorerApiError ? err.code : "UNAVAILABLE";
    return (
      <ErrorStateScreen
        code={code}
        detail={err instanceof Error ? err.message : undefined}
      />
    );
  }
  return <ProcessView process={env.data.process} snapshot={env.snapshot} />;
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
