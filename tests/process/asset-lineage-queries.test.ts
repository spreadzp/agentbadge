/**
 * SLICE-239-4: lineage query parity suite. One behavioral suite runs over
 * in-memory and PostgreSQL stores; depth is bounded by the shared limit.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  InMemoryAssetStore,
  type AssetStore,
  type Database,
} from "@agentbadge/database";
import { ASSET_LINEAGE_DEPTH_LIMIT } from "../../src/server/lib/process/asset/limits";
import { assetCompensationOperationRef } from "../../src/server/lib/process/asset/compensation";
import {
  ASSET_OPERATION_ERROR,
  splitAsset,
} from "../../src/server/lib/process/asset/operations";
import {
  descendantsOf,
  lineageOf,
  lineageTree,
  pathBetween,
} from "../../src/server/lib/process/asset/queries";
import {
  buildLineageChain,
  LINEAGE_TENANT,
  lineageOpRef,
  linkLineageAssets,
  registerLineageAsset,
} from "./asset-lineage-test-utils";

const HAS_PG = Boolean(process.env.DATABASE_URL);

function registerParitySuite(label: string, makeStore: () => AssetStore) {
  describe(label, () => {
    let store: AssetStore | undefined;
    const getStore = () => (store ??= makeStore());

    const threeLevel = async (s: AssetStore) => {
      const root = await registerLineageAsset(s, "root");
      const mid = await registerLineageAsset(s, "mid");
      const leaf = await registerLineageAsset(s, "leaf");
      const rootMid = await linkLineageAssets(s, root.row, mid.row, "root-mid", "60");
      const midLeaf = await linkLineageAssets(s, mid.row, leaf.row, "mid-leaf", "25");
      return { root, mid, leaf, rootMid, midLeaf };
    };

    it("lineageOf and descendantsOf return the full transitive 3-level set", async () => {
      const s = getStore();
      const f = await threeLevel(s);

      const ancestors = await lineageOf({
        assetRef: f.leaf.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(ancestors).not.toBeNull();
      expect(ancestors!.root.id).toBe(f.leaf.row.id);
      expect(ancestors!.assets.map((a) => a.id)).toEqual([f.mid.row.id, f.root.row.id]);
      expect(ancestors!.edges.map((e) => e.id).sort()).toEqual(
        [f.rootMid.id, f.midLeaf.id].sort(),
      );
      expect(ancestors).toMatchObject({
        maxDepth: 2,
        truncated: false,
        depthLimitReached: false,
      });

      const descendants = await descendantsOf({
        assetRef: f.root.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(descendants).not.toBeNull();
      expect(descendants!.root.id).toBe(f.root.row.id);
      expect(descendants!.assets.map((a) => a.id)).toEqual([f.mid.row.id, f.leaf.row.id]);
      expect(descendants!.edges).toHaveLength(2);
      expect(descendants).toMatchObject({
        maxDepth: 2,
        truncated: false,
        depthLimitReached: false,
      });
    });

    it("pathBetween returns shortest ancestor→descendant path in either call direction", async () => {
      const s = getStore();
      const f = await threeLevel(s);

      const forward = await pathBetween({
        a: f.root.assetRef,
        b: f.leaf.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(forward).toMatchObject({
        found: true,
        direction: "a_is_ancestor_of_b",
        truncated: false,
      });
      expect(forward.assets.map((a) => a.id)).toEqual([
        f.root.row.id,
        f.mid.row.id,
        f.leaf.row.id,
      ]);
      expect(forward.edges.map((e) => e.id)).toEqual([f.rootMid.id, f.midLeaf.id]);

      const reverse = await pathBetween({
        a: f.leaf.assetRef,
        b: f.root.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(reverse).toMatchObject({
        found: true,
        direction: "b_is_ancestor_of_a",
      });
      expect(reverse.assets.map((a) => a.id)).toEqual([
        f.root.row.id,
        f.mid.row.id,
        f.leaf.row.id,
      ]);

      const unrelated = await registerLineageAsset(s, "unrelated");
      const missing = await pathBetween({
        a: f.root.assetRef,
        b: unrelated.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(missing).toMatchObject({ found: false, direction: null });
    });

    it("lineageTree exposes descendants with edge quantities and depth metadata", async () => {
      const s = getStore();
      const f = await threeLevel(s);

      const tree = await lineageTree({
        assetRef: f.root.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(tree).not.toBeNull();
      expect(tree).toMatchObject({
        maxDepth: 2,
        truncated: false,
        depthLimitReached: false,
      });
      expect(tree!.root.asset.id).toBe(f.root.row.id);
      expect(tree!.root.children).toHaveLength(1);
      const midNode = tree!.root.children[0]!;
      expect(midNode.asset.id).toBe(f.mid.row.id);
      expect(midNode.depth).toBe(1);
      expect(midNode.viaEdge?.quantity).toBe("60");
      expect(midNode.viaEdge?.unit).toBe("kg");
      expect(midNode.children).toHaveLength(1);
      expect(midNode.children[0]).toMatchObject({
        depth: 2,
        repeated: false,
        truncated: false,
      });
      expect(midNode.children[0]!.asset.id).toBe(f.leaf.row.id);
      expect(midNode.children[0]!.viaEdge?.quantity).toBe("25");
    });

    it("lineageTree child order is content-deterministic regardless of insertion order (239-8 F3)", async () => {
      const s = getStore();
      const parent = await registerLineageAsset(s, "ord-parent");
      // Insert children in REVERSE lexical order of their ref values —
      // memory returns insertion order, postgres its own; the public tree
      // must not leak backend ordering (cloud-verify finding F3).
      const zzz = await registerLineageAsset(s, "ord-zzz");
      const aaa = await registerLineageAsset(s, "ord-aaa");
      await linkLineageAssets(s, parent.row, zzz.row, "ord-link-z", "10");
      await linkLineageAssets(s, parent.row, aaa.row, "ord-link-a", "20");

      const tree = await lineageTree({
        assetRef: parent.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(tree).not.toBeNull();
      expect(tree!.root.children).toHaveLength(2);
      const values = tree!.root.children.map(
        (c) => c.asset.externalReferences[0]!.value,
      );
      expect(values).toEqual([...values].sort());
      expect(values[0]).toContain("ord-aaa");
    });

    it("descendant traversal is bounded at depth 64 with explicit truncation", async () => {
      const s = getStore();
      const chain = await buildLineageChain(s, "depth", ASSET_LINEAGE_DEPTH_LIMIT + 2);

      const result = await descendantsOf({
        assetRef: chain[0]!.assetRef,
        tenant: LINEAGE_TENANT,
      }, s);
      expect(result).not.toBeNull();
      expect(result!.assets).toHaveLength(ASSET_LINEAGE_DEPTH_LIMIT);
      expect(result).toMatchObject({
        maxDepth: ASSET_LINEAGE_DEPTH_LIMIT,
        truncated: true,
        depthLimitReached: true,
      });
    });

    it("compensation is append-only under single-use split: parent re-split rejects, correction consumes the wrong child", async () => {
      const s = getStore();
      const parent = await registerLineageAsset(s, "comp-parent");
      const wrong = await registerLineageAsset(s, "comp-wrong");
      const corrected = await registerLineageAsset(s, "comp-corrected");
      const originalOp = lineageOpRef("comp-original");

      const original = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: parent.assetRef, quantity: "60", unit: "kg" },
        children: [{ assetRef: wrong.assetRef, quantity: "60", unit: "kg" }],
        operationEventRef: originalOp,
      }, s);
      expect(original).toMatchObject({ ok: true });
      if (!original.ok) return;

      const compensationRef = assetCompensationOperationRef({
        compensates: originalOp,
        correction: lineageOpRef("comp-correction"),
        reason: "wrong destination batch",
      });
      const parentReSplit = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: parent.assetRef, quantity: "60", unit: "kg" },
        children: [{ assetRef: corrected.assetRef, quantity: "60", unit: "kg" }],
        operationEventRef: compensationRef,
      }, s);
      expect(parentReSplit).toMatchObject({
        ok: false,
        rejection: { code: ASSET_OPERATION_ERROR.PARENT_ALREADY_SPLIT },
      });

      const correction = await splitAsset({
        tenant: LINEAGE_TENANT,
        parent: { assetRef: wrong.assetRef, quantity: "60", unit: "kg" },
        children: [{ assetRef: corrected.assetRef, quantity: "60", unit: "kg" }],
        operationEventRef: compensationRef,
      }, s);
      expect(correction).toMatchObject({ ok: true });

      const parentHistory = await s.childrenOf(parent.row.id);
      expect(parentHistory).toHaveLength(1);
      expect(parentHistory[0]?.childAssetId).toBe(wrong.row.id);
      expect(parentHistory[0]?.operationEventRef).toEqual(originalOp);

      const wrongHistory = await s.childrenOf(wrong.row.id);
      expect(wrongHistory).toHaveLength(1);
      expect(wrongHistory[0]?.childAssetId).toBe(corrected.row.id);
      expect(wrongHistory[0]?.operationEventRef).toEqual(compensationRef);
      expect(wrongHistory[0]?.operationEventRef).toMatchObject({
        spec: "asset-lineage-compensation/1",
        compensates: originalOp,
      });
    });
  });
}

registerParitySuite("InMemoryAssetStore", () => new InMemoryAssetStore());

let database: Database | undefined;
afterAll(async () => {
  await database?.close();
});

describe.skipIf(!HAS_PG)("PostgreSQL AssetRepository", () => {
  registerParitySuite("Postgres implementation", () => {
    database ??= createDatabase({
      enabled: true,
      url: process.env.DATABASE_URL,
    });
    return database.assets;
  });
});
