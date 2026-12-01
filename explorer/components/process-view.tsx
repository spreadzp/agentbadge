import type {
  ExplorerProcessDetail,
  ExplorerViewMode,
  SnapshotMeta,
} from "@/lib/contract";
import { DetailSurface } from "./detail-surface";

/**
 * Process view — delegates to the single detail surface (268-05):
 * Detail / Timeline / Replay-controls as one view. The server page
 * passes the fetched canonical detail verbatim plus the resolved
 * owning-world view mode when it is unambiguous (268-08 H-2).
 */
export function ProcessView({
  process,
  snapshot,
  viewMode,
}: {
  process: ExplorerProcessDetail;
  snapshot: SnapshotMeta;
  /** Resolved world view mode — undefined = honestly unspecified. */
  viewMode?: ExplorerViewMode;
}) {
  return (
    <DetailSurface
      process={process}
      snapshot={snapshot}
      viewMode={viewMode}
    />
  );
}
