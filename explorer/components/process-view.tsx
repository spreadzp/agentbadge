import type { ExplorerProcessDetail } from "@/lib/contract";
import type { SnapshotMeta } from "@/lib/contract";
import { DetailSurface } from "./detail-surface";

/**
 * Process view — delegates to the single detail surface (268-05):
 * Detail / Timeline / Replay-controls as one view. The server page
 * passes the fetched canonical detail verbatim.
 */
export function ProcessView({
  process,
  snapshot,
}: {
  process: ExplorerProcessDetail;
  snapshot: SnapshotMeta;
}) {
  return <DetailSurface process={process} snapshot={snapshot} />;
}
