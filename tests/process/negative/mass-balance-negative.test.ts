/**
 * SLICE-239-3 / R3-11 case 11 (moved from 238-4): behavioral mass-balance
 * rejection must fail for its OWN reason — the conservation violation code,
 * never a generic validation/store error.
 */
import { describe, expect, it } from "vitest";
import { InMemoryAssetStore } from "@agentbadge/database";
import {
  ASSET_OPERATION_ERROR,
  splitAsset,
} from "../../../src/server/lib/process/asset/operations";
import type { AssetRef } from "../../../src/server/lib/process/projections/types";

const ref = (value: string): AssetRef => ({
  assetType: "physical.batch",
  domain: "supply-chain",
  externalReferences: [
    {
      namespace: "agentbadge:negative",
      referenceType: "batch",
      value,
    },
  ],
});

describe("negative case 11 — mass balance violation is its own rejection", () => {
  it("60kg → 20kg + 30kg rejects ASSET_CONSERVATION_VIOLATION", async () => {
    const result = await splitAsset({
      parent: { assetRef: ref("neg-parent-60"), quantity: "60", unit: "kg" },
      children: [
        { assetRef: ref("neg-child-20"), quantity: "20", unit: "kg" },
        { assetRef: ref("neg-child-30"), quantity: "30", unit: "kg" },
      ],
      operationEventRef: {
        spec: "asset-operation-negative/1",
        id: "r3-11-case-11",
      },
    }, new InMemoryAssetStore());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.code).toBe(
      ASSET_OPERATION_ERROR.CONSERVATION_VIOLATION,
    );
    expect(result.rejection.code).not.toBe(
      ASSET_OPERATION_ERROR.INPUT_INVALID,
    );
    expect(result.rejection.message).toMatch(/conservation/i);
  });
});
