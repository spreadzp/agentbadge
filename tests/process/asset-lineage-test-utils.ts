/** Shared deterministic helpers for EPIC-239 asset lineage tests. */
import type { AssetStore } from "@agentbadge/database";
import type { AssetRef } from "../../src/server/lib/process/projections/types";

export const LINEAGE_RUN = `r${Date.now()}`;
export const LINEAGE_TENANT = `tenant-${LINEAGE_RUN}`;
let lineageSeq = 0;
export const nextLineageSeq = () => ++lineageSeq;

export const lineageAssetRef = (label: string): AssetRef => ({
  assetType: "physical.batch",
  domain: "supply-chain",
  externalReferences: [
    {
      namespace: "agentbadge:lineage-test",
      referenceType: label.replace(/[^a-z0-9-]/g, "-").slice(0, 32) || "asset",
      value: `${label}-${LINEAGE_RUN}-${nextLineageSeq()}`,
    },
  ],
});

export const lineageOpRef = (label: string) => ({
  spec: "asset-lineage-test/1",
  id: `op-${label}-${LINEAGE_RUN}-${nextLineageSeq()}`,
});

export interface RegisteredLineageAsset {
  assetRef: AssetRef;
  row: { id: string; tenant: string; domain: string; assetType: string };
}

export async function registerLineageAsset(
  store: AssetStore,
  label: string,
  tenant = LINEAGE_TENANT,
): Promise<RegisteredLineageAsset> {
  const assetRef = lineageAssetRef(label);
  const row = await store.registerAsset({
    tenant,
    domain: assetRef.domain,
    assetType: assetRef.assetType,
    externalReferences: assetRef.externalReferences,
  });
  return { assetRef, row };
}

export async function linkLineageAssets(
  store: AssetStore,
  parent: RegisteredLineageAsset["row"],
  child: RegisteredLineageAsset["row"],
  label: string,
  quantity = "1",
) {
  return store.addRelationship({
    parentAssetId: parent.id,
    childAssetId: child.id,
    relationType: "SPLIT_FROM",
    operationEventRef: lineageOpRef(label),
    quantity,
    unit: "kg",
  });
}

/** Build a direct parent→child chain; count includes the root asset. */
export async function buildLineageChain(
  store: AssetStore,
  label: string,
  count: number,
  tenant = LINEAGE_TENANT,
): Promise<RegisteredLineageAsset[]> {
  const nodes: RegisteredLineageAsset[] = [];
  for (let i = 0; i < count; i++) {
    nodes.push(await registerLineageAsset(store, `${label}-${i}`, tenant));
  }
  for (let i = 0; i < nodes.length - 1; i++) {
    await linkLineageAssets(store, nodes[i]!.row, nodes[i + 1]!.row, `${label}-edge-${i}`);
  }
  return nodes;
}
