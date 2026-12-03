/**
 * SLICE-239-5: replay lineage block — the shipment vitrine exposes
 * public asset lineage (refs + edge quantities) without leaking internal
 * asset UUIDs or opaque operationEventRef payloads.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { ShipmentReplayResponseSchema } from "../../src/server/lib/econ-ledger/supply-chain/replay-types";
import { createEconLedgerShipmentsRoutes } from "../../src/server/routes/econ-ledger/econ-ledger-shipments-api";
import { shipmentAssetRef } from "../../src/server/lib/process/adapters/helpers";
import { splitAsset } from "../../src/server/lib/process/asset/operations";
import { makeChain, type MadeChain } from "./helpers/chain-fixture";

function appFor(chain: MadeChain): Hono {
  const app = new Hono();
  app.route("/", createEconLedgerShipmentsRoutes({ getDb: () => chain.db }));
  return app;
}

async function splitChainBatch(chain: MadeChain) {
  const parent = shipmentAssetRef(chain.shipmentId);
  const left = shipmentAssetRef(`${chain.shipmentId}-child-a`);
  const right = shipmentAssetRef(`${chain.shipmentId}-child-b`);
  const result = await splitAsset({
    parent: { assetRef: parent, quantity: "400", unit: "kg" },
    children: [
      { assetRef: left, quantity: "250", unit: "kg" },
      { assetRef: right, quantity: "150", unit: "kg" },
    ],
    operationEventRef: {
      spec: "asset-lineage-e2e-test/1",
      id: `split-${chain.shipmentId}`,
    },
  }, chain.db.assets);
  expect(result).toMatchObject({ ok: true, operation: "split" });
  return { parent, left, right };
}

describe("GET /api/ledger/shipments/:id — asset lineage block (239-5)", () => {
  it("shows parent → children lineage with edge quantities after a split", async () => {
    const chain = await makeChain({ lifecycle: "verified" });
    const refs = await splitChainBatch(chain);

    const res = await appFor(chain).request(`/api/ledger/shipments/${chain.shipmentId}`);
    expect(res.status).toBe(200);
    const body = ShipmentReplayResponseSchema.parse(await res.json());

    expect(body.lineage).toBeDefined();
    expect(body.lineage?.truncated).toBe(false);
    expect(body.lineage?.depthLimitReached).toBe(false);
    expect(body.lineage?.root.assetRef).toEqual({
      assetType: refs.parent.assetType,
      domain: refs.parent.domain,
      externalReferences: refs.parent.externalReferences,
    });
    expect(body.lineage?.root.children).toHaveLength(2);

    const byRef = new Map(
      body.lineage!.root.children.map((child) => [
        child.assetRef.externalReferences[0]?.value,
        child,
      ]),
    );
    expect(byRef.get(`${chain.shipmentId}-child-a`)).toMatchObject({
      relationType: "SPLIT_FROM",
      quantity: "250",
      unit: "kg",
      depth: 1,
    });
    expect(byRef.get(`${chain.shipmentId}-child-b`)).toMatchObject({
      relationType: "SPLIT_FROM",
      quantity: "150",
      unit: "kg",
      depth: 1,
    });

    // Public projection only: no database ids and no opaque operation payload.
    const serialized = JSON.stringify(body.lineage);
    expect(serialized).not.toContain("operationEventRef");
    expect(serialized).not.toContain("parentAssetId");
    expect(serialized).not.toContain("childAssetId");
    expect(serialized).not.toContain('"id"');
  });

  it("omits lineage honestly when the shipment batch was never registered/split", async () => {
    const chain = await makeChain({ lifecycle: "verified" });
    const res = await appFor(chain).request(`/api/ledger/shipments/${chain.shipmentId}`);
    expect(res.status).toBe(200);
    const body = ShipmentReplayResponseSchema.parse(await res.json());
    expect(body.lineage).toBeUndefined();
  });
});
