/** SLICE-282-4 + D-282-CN-5/6: enrichment worker — chain evidence →
 *  sendable pending rows; delivery-evidence voiding matrix; typed
 *  UNAVAILABLE vs anomaly. Split from refund-recon.test.ts (token cap). */
import { describe, expect, it } from "vitest";
import { encodeFunctionData, parseAbi } from "viem";

import {
  createInMemoryReceiptPullStores,
  InMemoryUsageRecordStore,
} from "@agentbadge/database";
import { enrichRefundRecords } from "../../src/server/lib/refund-enrichment";
import {
  AUTH_NONCE,
  chainDeps,
  NETWORK,
  PAYER,
  PAYTO,
  reconInsert,
  TX,
  twaInput,
  USDC,
} from "./refund-recon-testkit";

describe("enrichment worker (C12/C13)", () => {
  it("self-settle: nonce==txHash probes the tx directly — no getLogs", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(
      reconInsert({ nonce: TX }),
    );
    let logsCalls = 0;
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getTransaction: async (hash) =>
          hash === TX
            ? { input: twaInput({}), to: USDC }
            : null,
        getAuthUsedLogs: async () => {
          logsCalls++;
          return [];
        },
      }),
    );
    expect(logsCalls).toBe(0);
    expect(r.enriched).toBe(1);
    const after = await stores.refundRecords.getById(row.id);
    expect(after?.state).toBe("pending");
    expect(after?.paymentTx).toBe(TX);
    expect(after?.amountAtomic).toBe("1000000");
    expect(after?.asset?.toLowerCase()).toBe(USDC);
  });

  it("eip-3009: AuthorizationUsed(authorizer,nonce) → tx → input → pending", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getAuthUsedLogs: async (authorizer, nonce) =>
          authorizer.toLowerCase() === PAYER.toLowerCase() &&
          nonce === AUTH_NONCE
            ? [TX]
            : [],
        getTransaction: async (hash) =>
          hash === TX ? { input: twaInput({}), to: USDC } : null,
      }),
    );
    expect(r.enriched).toBe(1);
    const after = await stores.refundRecords.getById(row.id);
    expect(after?.state).toBe("pending");
    expect(after?.paymentTx).toBe(TX);
    expect(after?.amountAtomic).toBe("1000000");
  });

  it("re-run is a no-op (idempotent, R2-2)", async () => {
    const stores = createInMemoryReceiptPullStores();
    await stores.refundRecords.createOrGet(reconInsert());
    const deps = chainDeps({
      getAuthUsedLogs: async () => [TX],
      getTransaction: async () => ({ input: twaInput({}), to: USDC }),
    });
    const first = await enrichRefundRecords(stores.refundRecords, deps);
    const second = await enrichRefundRecords(stores.refundRecords, deps);
    expect(first.enriched).toBe(1);
    expect(second.enriched).toBe(0);
    expect(second.skipped).toBe(0); // no needs_enrichment rows left to check
  });

  it("no AuthorizationUsed event → anomaly + stays needs_enrichment", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps(), // nothing found anywhere
    );
    expect(r.anomalies).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
    // amount must NOT be invented (C13)
    expect((await stores.refundRecords.getById(row.id))?.amountAtomic).toBeNull();
  });

  it("authorizer != payer → anomaly, row stays for manual ops", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getAuthUsedLogs: async () => [TX],
        getTransaction: async () => ({
          input: twaInput({ from: "0x3333333333333333333333333333333333333333" }),
          to: USDC,
        }),
      }),
    );
    expect(r.anomalies).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("tx decodes but calls a different contract → anomaly", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getAuthUsedLogs: async () => [TX],
        getTransaction: async () => ({
          input: twaInput({}),
          to: "0x4444444444444444444444444444444444444444", // not USDC
        }),
      }),
    );
    expect(r.anomalies).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.paymentTx).toBeNull();
  });

  it("arc-audit C2: payee != seller payTo → anomaly, never enriched", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getAuthUsedLogs: async () => [TX],
        getTransaction: async () => ({
          // A payment to a THIRD party — proves nothing for this seller.
          input: twaInput({ to: "0x5555555555555555555555555555555555555555" }),
          to: USDC,
        }),
      }),
    );
    expect(r.anomalies).toBe(1);
    expect(r.enriched).toBe(0);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("arc-audit C2: reverted receipt → anomaly (a failed tx moved nothing)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getTransaction: async () => ({ input: twaInput({}), to: USDC }),
        getReceiptStatus: async () => "reverted",
      }),
    );
    expect(r.anomalies).toBe(1);
    expect(r.enriched).toBe(0);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("D-282-CN-5: UsageRecord ALONE never voids — no delivery evidence → manual-reconciliation anomaly", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const usageRecords = new InMemoryUsageRecordStore();
    await usageRecords.append({
      id: "ur_1",
      paymentId: TX,
      resource: "r",
      requestId: "rq_1",
      amount: "1000000",
      network: NETWORK,
      payerAddress: PAYER.toLowerCase(),
      nonce: AUTH_NONCE,
      createdAtMs: Date.now(),
      payload: {},
    });
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({ usageRecords }),
    );
    // neither voided nor enriched into a sendable state
    expect(r.voided).toBe(0);
    expect(r.enriched).toBe(0);
    expect(r.anomalies).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("C3: UR + VALID fulfillment evidence voids the recon row → voided terminal state", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const usageRecords = new InMemoryUsageRecordStore();
    await usageRecords.append({
      id: "ur_1",
      paymentId: TX,
      resource: "r",
      requestId: "rq_1",
      amount: "1000000",
      network: NETWORK,
      payerAddress: PAYER.toLowerCase(),
      nonce: AUTH_NONCE,
      createdAtMs: Date.now(),
      payload: {},
    });
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        usageRecords,
        fulfillmentOutcome: async () => "VALID",
      }),
    );
    expect(r.voided).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe("voided");
  });

  it("D-282-CN-5: UR + INVALID fulfillment (upstream_error) enriches — the debt is real", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const usageRecords = new InMemoryUsageRecordStore();
    await usageRecords.append({
      id: "ur_1",
      paymentId: TX,
      resource: "r",
      requestId: "rq_1",
      amount: "1000000",
      network: NETWORK,
      payerAddress: PAYER.toLowerCase(),
      nonce: AUTH_NONCE,
      createdAtMs: Date.now(),
      payload: {},
    });
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        usageRecords,
        fulfillmentOutcome: async () => "INVALID",
        getAuthUsedLogs: async () => [TX],
        getTransaction: async () => ({ input: twaInput({}), to: USDC }),
      }),
    );
    expect(r.voided).toBe(0);
    expect(r.enriched).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe("pending");
  });

  it("D-282-CN-6: chain probe throw is typed UNAVAILABLE — retried, never anomaly", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getAuthUsedLogs: async () => {
          throw new Error("rpc timeout");
        },
      }),
    );
    expect(r.unavailable).toBe(1);
    expect(r.anomalies).toBe(0);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("D-282-CN-6: null receipt (pending tx) is transient UNAVAILABLE, not anomaly", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getTransaction: async () => ({ input: twaInput({}), to: USDC }),
        getReceiptStatus: async () => null,
      }),
    );
    expect(r.unavailable).toBe(1);
    expect(r.anomalies).toBe(0);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("self-settle fast path verifies payee too (nonce==txHash, C2)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(
      reconInsert({ nonce: TX }),
    );
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getTransaction: async () => ({
          // payer paid a third party — the txHash resolves but is not our debt
          input: twaInput({ to: "0x5555555555555555555555555555555555555555" }),
          to: USDC,
        }),
      }),
    );
    expect(r.anomalies).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe(
      "needs_enrichment",
    );
  });

  it("bytes-signature TwA variant decodes (contract-wallet rail)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const BYTES_TWA = parseAbi([
      "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
    ]);
    const input = encodeFunctionData({
      abi: BYTES_TWA,
      functionName: "transferWithAuthorization",
      args: [
        PAYER as `0x${string}`,
        PAYTO as `0x${string}`,
        1_000_000n,
        0n,
        9_999_999_999n,
        AUTH_NONCE as `0x${string}`,
        "0x1234",
      ],
    });
    const r = await enrichRefundRecords(
      stores.refundRecords,
      chainDeps({
        getAuthUsedLogs: async () => [TX],
        getTransaction: async () => ({ input, to: USDC }),
      }),
    );
    expect(r.enriched).toBe(1);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe("pending");
  });
});

