/**
 * SLICE-239-4 behavioral negatives: lineage constraint failures must carry
 * their own reason, never a generic validation/store error.
 */
import { describe, expect, it } from "vitest";
import { InMemoryAssetStore } from "@agentbadge/database";
import { ASSET_LINEAGE_DEPTH_LIMIT } from "../../../src/server/lib/process/asset/limits";
import {
  ASSET_OPERATION_ERROR,
  splitAsset,
} from "../../../src/server/lib/process/asset/operations";
import {
  buildLineageChain,
  LINEAGE_TENANT,
  lineageAssetRef,
  lineageOpRef,
  linkLineageAssets,
  registerLineageAsset,
} from "../asset-lineage-test-utils";

describe("negative — lineage cycle is rejected for its own reason", () => {
  it("A→B then B→A is ASSET_CYCLE_DETECTED, not generic input/store failure", async () => {
    const store = new InMemoryAssetStore();
    const a = await registerLineageAsset(store, "neg-cycle-a");
    const b = await registerLineageAsset(store, "neg-cycle-b");
    await linkLineageAssets(store, a.row, b.row, "neg-cycle-ab");

    const result = await splitAsset({
      tenant: LINEAGE_TENANT,
      parent: { assetRef: b.assetRef, quantity: "1", unit: "kg" },
      children: [{ assetRef: a.assetRef, quantity: "1", unit: "kg" }],
      operationEventRef: lineageOpRef("neg-cycle-ba"),
    }, store);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.code).toBe(ASSET_OPERATION_ERROR.CYCLE_DETECTED);
    expect(result.rejection.code).not.toBe(ASSET_OPERATION_ERROR.INPUT_INVALID);
    expect(result.rejection.message).toMatch(/cycle/i);
  });
});

describe("negative — bounded cycle check fails closed for its own reason", () => {
  it("depth-truncated reachability is ASSET_CYCLE_CHECK_TRUNCATED", async () => {
    const store = new InMemoryAssetStore();
    const chain = await buildLineageChain(
      store,
      "neg-depth",
      ASSET_LINEAGE_DEPTH_LIMIT + 2,
    );
    const result = await splitAsset({
      tenant: LINEAGE_TENANT,
      parent: { assetRef: lineageAssetRef("neg-depth-parent"), quantity: "1", unit: "kg" },
      children: [{ assetRef: chain[0]!.assetRef, quantity: "1", unit: "kg" }],
      operationEventRef: lineageOpRef("neg-depth-op"),
    }, store);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.code).toBe(ASSET_OPERATION_ERROR.CYCLE_CHECK_TRUNCATED);
    expect(result.rejection.code).not.toBe(ASSET_OPERATION_ERROR.CYCLE_DETECTED);
    expect(result.rejection.message).toMatch(/depth|truncat/i);
  });
});
