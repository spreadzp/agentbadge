/**
 * Iterative bounded lineage graph traversal (D-239-Q4). Repos expose only
 * direct edges; this module is the one server-side implementation shared by
 * constraints and queries, so memory/Postgres behavior cannot diverge.
 */
import { ASSET_LINEAGE_DEPTH_LIMIT } from "./limits";
import type {
  AssetLineageStorePort,
  AssetRelationshipEdge,
} from "./types";

export type LineageTraversalDirection = "ancestors" | "descendants";

export interface LineageTraversal {
  rootAssetId: string;
  /** Transitive asset ids excluding root, in BFS discovery order. */
  assetIds: string[];
  /** Unique traversed edges whose endpoints are inside the bounded result. */
  edges: AssetRelationshipEdge[];
  maxDepth: number;
  truncated: boolean;
  depthLimitReached: boolean;
}

async function adjacentEdges(
  store: AssetLineageStorePort,
  assetId: string,
  direction: LineageTraversalDirection,
): Promise<AssetRelationshipEdge[]> {
  return direction === "descendants"
    ? store.childrenOf(assetId)
    : store.parentsOf(assetId);
}

function adjacentAssetId(
  edge: AssetRelationshipEdge,
  direction: LineageTraversalDirection,
): string {
  return direction === "descendants" ? edge.childAssetId : edge.parentAssetId;
}

/** Bounded BFS over incoming or outgoing lineage edges. */
export async function traverseLineage(
  store: AssetLineageStorePort,
  rootAssetId: string,
  direction: LineageTraversalDirection,
  depthLimit = ASSET_LINEAGE_DEPTH_LIMIT,
): Promise<LineageTraversal> {
  const visited = new Set([rootAssetId]);
  const assetIds: string[] = [];
  const edgesById = new Map<string, AssetRelationshipEdge>();
  const queue = [{ assetId: rootAssetId, depth: 0 }];
  let maxDepth = 0;
  let truncated = false;
  let depthLimitReached = false;

  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { assetId, depth } = queue[cursor]!;
    if (depth === depthLimit) depthLimitReached = true;
    const adjacent = await adjacentEdges(store, assetId, direction);
    for (const edge of adjacent) {
      const nextId = adjacentAssetId(edge, direction);
      if (depth >= depthLimit) {
        if (visited.has(nextId)) {
          edgesById.set(edge.id, edge);
        } else {
          truncated = true;
        }
        continue;
      }
      if (!visited.has(nextId)) {
        visited.add(nextId);
        assetIds.push(nextId);
        edgesById.set(edge.id, edge);
        const nextDepth = depth + 1;
        maxDepth = Math.max(maxDepth, nextDepth);
        queue.push({ assetId: nextId, depth: nextDepth });
      } else {
        // Diamonds are valid lineage: include every induced edge, while the
        // node itself is reported once in shortest-depth discovery order.
        edgesById.set(edge.id, edge);
      }
    }
  }

  return {
    rootAssetId,
    assetIds,
    edges: [...edgesById.values()],
    maxDepth,
    truncated,
    depthLimitReached,
  };
}

export interface DirectedLineagePath {
  found: boolean;
  /** Endpoint-inclusive ordered ancestor→descendant asset ids when found. */
  assetIds: string[];
  /** Ordered parent→child path edges when found. */
  edges: AssetRelationshipEdge[];
  truncated: boolean;
  depthLimitReached: boolean;
}

function reconstructPath(
  fromAssetId: string,
  toAssetId: string,
  parentById: Map<string, { parentAssetId: string; edge: AssetRelationshipEdge }>,
): { assetIds: string[]; edges: AssetRelationshipEdge[] } {
  const assetIds = [toAssetId];
  const edges: AssetRelationshipEdge[] = [];
  let current = toAssetId;
  while (current !== fromAssetId) {
    const parent = parentById.get(current);
    if (!parent) break;
    assetIds.unshift(parent.parentAssetId);
    edges.unshift(parent.edge);
    current = parent.parentAssetId;
  }
  return { assetIds, edges };
}

/** Shortest bounded parent→child path from one asset to another. */
export async function findDirectedLineagePath(
  store: AssetLineageStorePort,
  fromAssetId: string,
  toAssetId: string,
  depthLimit = ASSET_LINEAGE_DEPTH_LIMIT,
): Promise<DirectedLineagePath> {
  if (fromAssetId === toAssetId) {
    return {
      found: true,
      assetIds: [fromAssetId],
      edges: [],
      truncated: false,
      depthLimitReached: false,
    };
  }
  const visited = new Set([fromAssetId]);
  const parentById = new Map<string, { parentAssetId: string; edge: AssetRelationshipEdge }>();
  const queue = [{ assetId: fromAssetId, depth: 0 }];
  let truncated = false;
  let depthLimitReached = false;

  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { assetId, depth } = queue[cursor]!;
    if (depth === depthLimit) depthLimitReached = true;
    for (const edge of await store.childrenOf(assetId)) {
      const nextId = edge.childAssetId;
      if (depth >= depthLimit) {
        if (!visited.has(nextId)) truncated = true;
        continue;
      }
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      parentById.set(nextId, { parentAssetId: assetId, edge });
      if (nextId === toAssetId) {
        const path = reconstructPath(fromAssetId, toAssetId, parentById);
        return {
          found: true,
          ...path,
          truncated: false,
          depthLimitReached: false,
        };
      }
      queue.push({ assetId: nextId, depth: depth + 1 });
    }
  }

  return {
    found: false,
    assetIds: [],
    edges: [],
    truncated,
    depthLimitReached,
  };
}
