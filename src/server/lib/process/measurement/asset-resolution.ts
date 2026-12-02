/** SLICE-240-1 (D-240-Q5): strict subjectAssetRef resolution. */
import type { MeasurementAssetRef } from "./types";
import type { MeasurementAssetResolver } from "./ingest";

/** Any one exact external-reference hit resolves the asset; no fuzzy match,
 *  no derivation, no mutation/registration as a side effect. */
export async function subjectAssetExists(
  assets: MeasurementAssetResolver,
  assetRef: MeasurementAssetRef,
  tenant?: string,
): Promise<boolean> {
  for (const ref of assetRef.externalReferences) {
    const found = await assets.findByRef({
      tenant,
      namespace: ref.namespace,
      referenceType: ref.referenceType,
      value: ref.value,
    });
    if (
      found &&
      found.domain === assetRef.domain &&
      found.assetType === assetRef.assetType
    ) {
      return true;
    }
  }
  return false;
}
