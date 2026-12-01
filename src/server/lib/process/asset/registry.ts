/** Lazy/idempotent asset registration used by lineage write operations. */
import type {
  AssetLineageStorePort,
  AssetOperationRejection,
  AssetQuantityInput,
  RegisteredAsset,
} from "./types";
import { ASSET_OPERATION_ERROR } from "./types";

async function ensureAsset(
  store: AssetLineageStorePort,
  tenant: string | undefined,
  input: AssetQuantityInput,
): Promise<{ asset: RegisteredAsset } | { rejection: AssetOperationRejection }> {
  const asset = await store.registerAsset({
    tenant,
    domain: input.assetRef.domain,
    assetType: input.assetRef.assetType,
    externalReferences: input.assetRef.externalReferences.map((r) => ({
      namespace: r.namespace,
      referenceType: r.referenceType,
      value: r.value,
    })),
  });
  if (
    asset.domain !== input.assetRef.domain ||
    asset.assetType !== input.assetRef.assetType
  ) {
    return {
      rejection: {
        code: ASSET_OPERATION_ERROR.IDENTITY_MISMATCH,
        message: "external reference resolves to an asset with different domain/assetType",
        field: "assetRef",
      },
    };
  }
  return { asset };
}

export async function ensureAssets(
  store: AssetLineageStorePort,
  tenant: string | undefined,
  inputs: readonly AssetQuantityInput[],
): Promise<{ assets: RegisteredAsset[] } | { rejection: AssetOperationRejection }> {
  const assets: RegisteredAsset[] = [];
  for (const input of inputs) {
    const ensured = await ensureAsset(store, tenant, input);
    if ("rejection" in ensured) return ensured;
    assets.push(ensured.asset);
  }
  return { assets };
}
