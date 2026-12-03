/**
 * SLICE-239-4 bounded lineage queries. Results expose truncation explicitly;
 * a bounded query never pretends a truncated graph is complete (D-239-Q4).
 */
import type { AssetRef } from "../projections/types";
import { ASSET_LINEAGE_DEPTH_LIMIT } from "./limits";
import {
  findDirectedLineagePath,
  traverseLineage,
} from "./traversal";
import type {
  AssetLineageStorePort,
  AssetRelationshipEdge,
  RegisteredAsset,
} from "./types";

export interface LineageAssetQueryInput {
  assetRef: AssetRef;
  tenant?: string;
}

export interface LineageSetResult {
  root: RegisteredAsset;
  /** Transitive ancestors/descendants excluding root, BFS order. */
  assets: RegisteredAsset[];
  edges: AssetRelationshipEdge[];
  maxDepth: number;
  truncated: boolean;
  depthLimitReached: boolean;
}

async function resolveAsset(
  store: AssetLineageStorePort,
  assetRef: AssetRef,
  tenant?: string,
): Promise<RegisteredAsset | null> {
  const ref = assetRef.externalReferences[0];
  if (!ref) return null;
  return store.findByRef({
    tenant,
    namespace: ref.namespace,
    referenceType: ref.referenceType,
    value: ref.value,
  });
}

async function hydrateAssets(
  store: AssetLineageStorePort,
  assetIds: readonly string[],
): Promise<RegisteredAsset[]> {
  const assets: RegisteredAsset[] = [];
  for (const id of assetIds) {
    const asset = await store.getById(id);
    if (asset) assets.push(asset);
  }
  return assets;
}

async function lineageSet(
  input: LineageAssetQueryInput,
  store: AssetLineageStorePort,
  direction: "ancestors" | "descendants",
): Promise<LineageSetResult | null> {
  const root = await resolveAsset(store, input.assetRef, input.tenant);
  if (!root) return null;
  const traversal = await traverseLineage(
    store,
    root.id,
    direction,
    ASSET_LINEAGE_DEPTH_LIMIT,
  );
  return {
    root,
    assets: await hydrateAssets(store, traversal.assetIds),
    edges: traversal.edges,
    maxDepth: traversal.maxDepth,
    truncated: traversal.truncated,
    depthLimitReached: traversal.depthLimitReached,
  };
}

/** All transitive ancestors of the asset, excluding the root asset itself. */
export async function lineageOf(
  input: LineageAssetQueryInput,
  store: AssetLineageStorePort,
): Promise<LineageSetResult | null> {
  return lineageSet(input, store, "ancestors");
}

/** All transitive descendants of the asset, excluding the root asset itself. */
export async function descendantsOf(
  input: LineageAssetQueryInput,
  store: AssetLineageStorePort,
): Promise<LineageSetResult | null> {
  return lineageSet(input, store, "descendants");
}

export interface PathBetweenInput {
  a: AssetRef;
  b: AssetRef;
  tenant?: string;
}

export interface PathBetweenResult {
  found: boolean;
  direction: "a_is_ancestor_of_b" | "b_is_ancestor_of_a" | "same_asset" | null;
  /** Endpoint-inclusive ordered ancestor→descendant assets when found. */
  assets: RegisteredAsset[];
  edges: AssetRelationshipEdge[];
  truncated: boolean;
  depthLimitReached: boolean;
}

const emptyPath = (
  truncated = false,
  depthLimitReached = false,
): PathBetweenResult => ({
  found: false,
  direction: null,
  assets: [],
  edges: [],
  truncated,
  depthLimitReached,
});

/** Shortest bounded lineage path in either direction, returned in ancestor→descendant order. */
export async function pathBetween(
  input: PathBetweenInput,
  store: AssetLineageStorePort,
): Promise<PathBetweenResult> {
  const a = await resolveAsset(store, input.a, input.tenant);
  const b = await resolveAsset(store, input.b, input.tenant);
  if (!a || !b) return emptyPath();
  if (a.id === b.id) {
    return {
      found: true,
      direction: "same_asset",
      assets: [a],
      edges: [],
      truncated: false,
      depthLimitReached: false,
    };
  }

  const aToB = await findDirectedLineagePath(store, a.id, b.id);
  const bToA = await findDirectedLineagePath(store, b.id, a.id);
  const useAtoB = aToB.found && (!bToA.found || aToB.edges.length <= bToA.edges.length);
  const selected = useAtoB ? aToB : bToA;
  if (!selected.found) {
    return emptyPath(
      aToB.truncated || bToA.truncated,
      aToB.depthLimitReached || bToA.depthLimitReached,
    );
  }
  return {
    found: true,
    direction: useAtoB ? "a_is_ancestor_of_b" : "b_is_ancestor_of_a",
    assets: await hydrateAssets(store, selected.assetIds),
    edges: selected.edges,
    truncated: selected.truncated,
    depthLimitReached: selected.depthLimitReached,
  };
}

export interface LineageTreeNode {
  asset: RegisteredAsset;
  depth: number;
  /** Incoming parent→this edge; carries quantity/unit for non-root nodes. */
  viaEdge: AssetRelationshipEdge | null;
  children: LineageTreeNode[];
  /** Already expanded elsewhere in this DAG — not expanded again. */
  repeated: boolean;
  /** Child edges exist beyond the depth bound and were not expanded. */
  truncated: boolean;
}

export interface LineageTreeResult {
  root: LineageTreeNode;
  maxDepth: number;
  truncated: boolean;
  depthLimitReached: boolean;
}

/** Content-deterministic child ordering key (239-8 F3): canonical external
 *  refs first (the public identity), edge quantity/unit as tie-break. Never
 *  the internal uuid — that would re-introduce per-backend ordering. */
function lineageChildSortKey(node: LineageTreeNode): string {
  const refs = node.asset.externalReferences
    .map((r) => `${r.namespace}|${r.referenceType}|${r.value}`)
    .sort()
    .join("\u001f");
  return `${refs}\u001e${node.viaEdge?.quantity ?? ""}\u001e${node.viaEdge?.unit ?? ""}`;
}

/** Descendant tree with quantities on `viaEdge`; DAG repeats are marked, not re-expanded. */
export async function lineageTree(
  input: LineageAssetQueryInput,
  store: AssetLineageStorePort,
): Promise<LineageTreeResult | null> {
  const rootAsset = await resolveAsset(store, input.assetRef, input.tenant);
  if (!rootAsset) return null;
  const expanded = new Set<string>();
  const state = { maxDepth: 0, truncated: false, depthLimitReached: false };

  const build = async (
    asset: RegisteredAsset,
    depth: number,
    viaEdge: AssetRelationshipEdge | null,
  ): Promise<LineageTreeNode> => {
    state.maxDepth = Math.max(state.maxDepth, depth);
    if (depth === ASSET_LINEAGE_DEPTH_LIMIT) state.depthLimitReached = true;
    const node: LineageTreeNode = {
      asset,
      depth,
      viaEdge,
      children: [],
      repeated: false,
      truncated: false,
    };
    if (expanded.has(asset.id)) {
      node.repeated = true;
      return node;
    }
    expanded.add(asset.id);
    const childEdges = await store.childrenOf(asset.id);
    if (depth >= ASSET_LINEAGE_DEPTH_LIMIT) {
      if (childEdges.length > 0) {
        node.truncated = true;
        state.truncated = true;
      }
      return node;
    }
    // 239-8 F3: backend child order is undefined (memory = insertion,
    // postgres = row order) — the public tree must be content-deterministic,
    // so children are sorted by their canonical external refs (+edge
    // quantity/unit as tie-break), never by backend/insertion order.
    const built: LineageTreeNode[] = [];
    for (const edge of childEdges) {
      const childAsset = await store.getById(edge.childAssetId);
      if (!childAsset) continue;
      built.push(await build(childAsset, depth + 1, edge));
    }
    built.sort((a, b) => lineageChildSortKey(a).localeCompare(lineageChildSortKey(b)));
    node.children.push(...built);
    return node;
  };

  return {
    root: await build(rootAsset, 0, null),
    maxDepth: state.maxDepth,
    truncated: state.truncated,
    depthLimitReached: state.depthLimitReached,
  };
}
