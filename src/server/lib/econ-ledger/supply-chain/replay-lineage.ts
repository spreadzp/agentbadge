/**
 * SLICE-239-5: shipment replay lineage projection — converts the bounded
 * asset-lineage tree into the public replay shape. This is a read-side
 * projection only: internal asset UUIDs and opaque operationEventRef
 * payloads never cross the API boundary.
 */
import type { AssetLineageStorePort } from "../../process/asset/types";
import {
  lineageTree,
  type LineageTreeNode,
} from "../../process/asset/queries";
import { shipmentAssetRef } from "../../process/adapters/helpers";
import type {
  ReplayLineage,
  ReplayLineageNode,
} from "./replay-types";

function publicNode(node: LineageTreeNode): ReplayLineageNode {
  const edge = node.viaEdge;
  return {
    assetRef: {
      assetType: node.asset.assetType,
      domain: node.asset.domain,
      externalReferences: node.asset.externalReferences.map((ref) => ({
        namespace: ref.namespace,
        referenceType: ref.referenceType,
        value: ref.value,
      })),
    },
    depth: node.depth,
    ...(edge !== null ? { relationType: edge.relationType } : {}),
    ...(edge?.quantity !== null && edge?.quantity !== undefined
      ? { quantity: edge.quantity }
      : {}),
    ...(edge?.unit !== null && edge?.unit !== undefined ? { unit: edge.unit } : {}),
    repeated: node.repeated,
    truncated: node.truncated,
    children: node.children.map(publicNode),
  };
}

/** Bounded descendant lineage for the shipment batch AssetRef, or null
 *  when the batch is absent from the asset registry. */
export async function shipmentReplayLineage(
  assets: AssetLineageStorePort,
  shipmentId: string,
  tenant?: string,
): Promise<ReplayLineage | null> {
  const tree = await lineageTree(
    {
      assetRef: shipmentAssetRef(shipmentId),
      ...(tenant !== undefined ? { tenant } : {}),
    },
    assets,
  );
  if (tree === null) return null;
  return {
    root: publicNode(tree.root),
    maxDepth: tree.maxDepth,
    truncated: tree.truncated,
    depthLimitReached: tree.depthLimitReached,
  };
}
