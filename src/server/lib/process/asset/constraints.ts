/** Server-side lineage graph constraints (D-239-Q1), bounded by D-239-Q4. */
import { traverseLineage } from "./traversal";
import type { AssetLineageStorePort, AssetOperationRejection } from "./types";
import { ASSET_OPERATION_ERROR } from "./types";

/**
 * Adding parent→child closes a cycle iff child can already reach parent.
 * If the bounded traversal truncates before proving absence, fail closed:
 * a truncated check is not evidence of acyclicity.
 */
export async function lineageCycleRejection(
  store: AssetLineageStorePort,
  parentAssetId: string,
  childAssetId: string,
): Promise<AssetOperationRejection | null> {
  const reachable = await traverseLineage(store, childAssetId, "descendants");
  if (reachable.assetIds.includes(parentAssetId)) {
    return {
      code: ASSET_OPERATION_ERROR.CYCLE_DETECTED,
      message: "lineage cycle detected: child already reaches parent",
      field: "childAssetRef",
    };
  }
  if (reachable.truncated) {
    return {
      code: ASSET_OPERATION_ERROR.CYCLE_CHECK_TRUNCATED,
      message: "cycle check truncated at lineage depth limit; refusing write fail-closed",
      field: "childAssetRef",
    };
  }
  return null;
}
