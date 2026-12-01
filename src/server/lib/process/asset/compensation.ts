/**
 * SLICE-239-4 append-only compensation marker. A correction is a new
 * operationEventRef pointing at the operation it compensates; the original
 * relationship rows are never rewritten or deleted.
 */
export const ASSET_LINEAGE_COMPENSATION_SPEC = "asset-lineage-compensation/1";

export interface AssetCompensationOperationRefInput {
  /** operationEventRef of the erroneous/superseded lineage operation. */
  compensates: unknown;
  /** operation identity of the correcting operation itself. */
  correction: unknown;
  reason?: string;
}

export interface AssetCompensationOperationRef {
  spec: typeof ASSET_LINEAGE_COMPENSATION_SPEC;
  compensates: unknown;
  correction: unknown;
  reason?: string;
}

export function assetCompensationOperationRef(
  input: AssetCompensationOperationRefInput,
): AssetCompensationOperationRef {
  if (input.compensates === undefined || input.compensates === null) {
    throw new Error("compensates operationEventRef is required");
  }
  if (input.correction === undefined || input.correction === null) {
    throw new Error("correction operationEventRef is required");
  }
  return {
    spec: ASSET_LINEAGE_COMPENSATION_SPEC,
    compensates: input.compensates,
    correction: input.correction,
    ...(input.reason ? { reason: input.reason } : {}),
  };
}

export function isAssetCompensationOperationRef(
  value: unknown,
): value is AssetCompensationOperationRef {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { spec?: unknown }).spec === ASSET_LINEAGE_COMPENSATION_SPEC
  );
}
