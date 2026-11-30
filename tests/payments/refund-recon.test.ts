/**
 * SLICE-282-4 (EPIC-282): refund recon + enrichment worker.
 *
 * - Prisma-backed RefundLog (refund_records): create-or-get on
 *   (network,payer,nonce) — concurrent refuses converge to ONE row
 *   (C11/C17); nonce-null legacy inserts always create (json parity).
 * - lookupByPaymentIdentity: pull refused-branch lookup — recon row by
 *   key first, legacy json rows match paymentTx==nonce (self-settle
 *   nonce IS the txHash).
 * - Enrichment worker (C12/C13): needs_enrichment → chain evidence →
 *   pending. Self-settle: nonce==txHash probes getTransaction directly
 *   (no getLogs round-trip). EIP-3009: AuthorizationUsed(authorizer,
 *   nonce) → tx → transferWithAuthorization input → authorizer/amount/
 *   asset verified. Missing/contradictory → reconciliation_anomaly,
 *   row stays needs_enrichment — the amount is never invented.
 * - Idempotent: re-run is a no-op; the guarded transition absorbs a
 *   concurrent enricher (R2-2).
 */
import { describe, expect, it } from "vitest";
import { encodeFunctionData, parseAbi } from "viem";

import {
  createInMemoryReceiptPullStores,
  InMemoryUsageRecordStore,
  type RefundRecordInsert,
} from "@agentbadge/database";
import {
  createMemoryRefundLog,
  createPrismaRefundLog,
  createRefundService,
  lookupByPaymentIdentity,
} from "../../src/server/lib/refund-log";
import {
  enrichRefundRecords,
  type EnrichmentChainDeps,
} from "../../src/server/lib/refund-enrichment";

const PAYER = "0x2222222222222222222222222222222222222222";
const PAYTO = "0x9999999999999999999999999999999999999999";
const USDC = "0x3600000000000000000000000000000000000000";
const NETWORK = "eip155:5042002";
const TX = `0x${"aa".repeat(32)}`;
const AUTH_NONCE = `0x${"bb".repeat(32)}`;

const TWA_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

const twaInput = (args: {
  from?: string;
  to?: string;
  value?: bigint;
  nonce?: string;
}) =>
  encodeFunctionData({
    abi: TWA_ABI,
    functionName: "transferWithAuthorization",
    args: [
      (args.from ?? PAYER) as `0x${string}`,
      (args.to ?? PAYTO) as `0x${string}`,
      args.value ?? 1_000_000n,
      0n,
      9_999_999_999n,
      (args.nonce ?? AUTH_NONCE) as `0x${string}`,
      27,
      `0x${"11".repeat(32)}`,
      `0x${"22".repeat(32)}`,
    ],
  });

function reconInsert(over: Partial<RefundRecordInsert> = {}): RefundRecordInsert {
  return {
    network: NETWORK,
    payer: PAYER,
    nonce: AUTH_NONCE,
    reason: "receipt-pull recon",
    source: "receipt_pull",
    ...over,
  };
}

function chainDeps(over: Partial<EnrichmentChainDeps> = {}): EnrichmentChainDeps {
  return {
    usdcAddress: USDC,
    payTo: PAYTO,
    getTransaction: async () => null,
    getReceiptStatus: async () => "success",
    getAuthUsedLogs: async () => [],
    ...over,
  };
}

describe("prisma refund log (create-or-get, C11/C17)", () => {
  it("put keyed → one row; second put same key returns the existing row", async () => {
    const stores = createInMemoryReceiptPullStores();
    const log = createPrismaRefundLog(stores.refundRecords);
    const rec = {
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      status: "pending" as const,
      reason: "refusal",
      createdAt: new Date().toISOString(),
      network: NETWORK,
      nonce: TX,
    };
    const a = await log.put({ id: "rf_a", ...rec });
    const b = await log.put({ id: "rf_b", ...rec });
    expect(a.id).toBe("rf_a");
    expect(b.id).toBe("rf_a"); // same (network,payer,nonce) → same record
    expect(await log.list()).toHaveLength(1);
  });

  it("nonce-less records always create (legacy parity)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const log = createPrismaRefundLog(stores.refundRecords);
    await log.put({
      id: "rf_1",
      payer: PAYER as `0x${string}`,
      amountAtomic: "1",
      paymentTx: TX,
      status: "pending",
      reason: "legacy",
      createdAt: new Date().toISOString(),
    });
    await log.put({
      id: "rf_2",
      payer: PAYER as `0x${string}`,
      amountAtomic: "1",
      paymentTx: TX,
      status: "pending",
      reason: "legacy",
      createdAt: new Date().toISOString(),
    });
    expect(await log.list()).toHaveLength(2);
  });

  it("maps needs_enrichment rows through get/list without inventing fields", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const log = createPrismaRefundLog(stores.refundRecords);
    const got = await log.get(row.id);
    expect(got?.status).toBe("needs_enrichment");
    expect(got?.nonce).toBe(AUTH_NONCE);
    expect((await log.list()).map((r) => r.id)).toContain(row.id);
  });
});

describe("RefundService keyed records", () => {
  it("recordRefund carries network+nonce → dedupes on retry (C11)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const svc = createRefundService({
      log: createPrismaRefundLog(stores.refundRecords),
      autoEnabled: () => false,
    });
    const a = await svc.recordRefund({
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      reason: "refusal",
      network: NETWORK,
      nonce: TX,
    });
    const b = await svc.recordRefund({
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      reason: "refusal",
      network: NETWORK,
      nonce: TX,
    });
    expect(a.id).toBe(b.id);
    expect(await stores.refundRecords.listByState("pending")).toHaveLength(1);
  });

  it("tryAutoRefund never sends a needs_enrichment record (C13)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    let sent = 0;
    const svc = createRefundService({
      log: createPrismaRefundLog(stores.refundRecords),
      autoEnabled: () => true,
      send: async () => {
        sent++;
        return `0x${"cc".repeat(32)}` as `0x${string}`;
      },
    });
    const result = await svc.tryAutoRefund({
      id: row.id,
      payer: PAYER as `0x${string}`,
      amountAtomic: "",
      paymentTx: "",
      status: "needs_enrichment",
      reason: row.reason,
      createdAt: row.createdAt ?? "",
      network: NETWORK,
      nonce: AUTH_NONCE,
    });
    expect(sent).toBe(0);
    expect(result.status).toBe("needs_enrichment");
  });
});

describe("lookupByPaymentIdentity (pull refused branch)", () => {
  it("recon row wins by key", async () => {
    const stores = createInMemoryReceiptPullStores();
    const { row } = await stores.refundRecords.createOrGet(reconInsert());
    const hit = await lookupByPaymentIdentity({
      store: stores.refundRecords,
      network: NETWORK,
      payer: PAYER,
      nonce: AUTH_NONCE,
    });
    expect(hit).toEqual({ kind: "recon", row });
  });

  it("legacy json row matches paymentTx == nonce (self-settle)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const legacy = createMemoryRefundLog();
    await legacy.put({
      id: "rf_old",
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      status: "sent",
      reason: "old refusal",
      createdAt: new Date().toISOString(),
      refundTx: `0x${"dd".repeat(32)}`,
    });
    const hit = await lookupByPaymentIdentity({
      store: stores.refundRecords,
      legacy,
      network: NETWORK,
      payer: PAYER,
      nonce: TX,
    });
    expect(hit?.kind).toBe("legacy");
    if (hit?.kind === "legacy") {
      expect(hit.record.status).toBe("sent");
      expect(hit.record.refundTx).toBe(`0x${"dd".repeat(32)}`);
    }
  });

  it("miss → null (pull falls to chain path)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const hit = await lookupByPaymentIdentity({
      store: stores.refundRecords,
      legacy: createMemoryRefundLog(),
      network: NETWORK,
      payer: PAYER,
      nonce: AUTH_NONCE,
    });
    expect(hit).toBeNull();
  });
});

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

  it("arc-audit C3: a landed UsageRecord voids the recon row → failed", async () => {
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
    expect(r.voided).toBe(1);
    expect(r.enriched).toBe(0);
    expect((await stores.refundRecords.getById(row.id))?.state).toBe("failed");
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

describe("arc-audit C1: tryAutoRefund claim CAS — sent persists", () => {
  it("send success persists 'sent' through a guarded transition", async () => {
    const stores = createInMemoryReceiptPullStores();
    const svc = createRefundService({
      log: createPrismaRefundLog(stores.refundRecords),
      autoEnabled: () => true,
      send: async () => `0x${"cc".repeat(32)}` as `0x${string}`,
    });
    const rec = await svc.recordRefund({
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      reason: "refusal",
      network: NETWORK,
      nonce: TX,
    });
    const out = await svc.tryAutoRefund(rec);
    expect(out.status).toBe("sent");
    // The DB row must carry the terminal state — not just the returned copy.
    const persisted = await stores.refundRecords.getById(rec.id);
    expect(persisted?.state).toBe("sent");
    expect(persisted?.refundTx).toBe(`0x${"cc".repeat(32)}`);
  });

  it("a retried refusal on a sent row does NOT send again", async () => {
    const stores = createInMemoryReceiptPullStores();
    let sends = 0;
    const svc = createRefundService({
      log: createPrismaRefundLog(stores.refundRecords),
      autoEnabled: () => true,
      send: async () => {
        sends++;
        return `0x${"cc".repeat(32)}` as `0x${string}`;
      },
    });
    const rec = await svc.recordRefund({
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      reason: "refusal",
      network: NETWORK,
      nonce: TX,
    });
    await svc.tryAutoRefund(rec);
    const again = await svc.tryAutoRefund(rec); // stale status:"pending" copy
    expect(sends).toBe(1);
    expect(again.status).not.toBe("sent");
  });

  it("send failure lands as 'failed' — still persisted, never thrown", async () => {
    const stores = createInMemoryReceiptPullStores();
    const svc = createRefundService({
      log: createPrismaRefundLog(stores.refundRecords),
      autoEnabled: () => true,
      send: async () => {
        throw new Error("rpc down");
      },
    });
    const rec = await svc.recordRefund({
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      reason: "refusal",
      network: NETWORK,
      nonce: TX,
    });
    const out = await svc.tryAutoRefund(rec);
    expect(out.status).toBe("failed");
    expect((await stores.refundRecords.getById(rec.id))?.state).toBe("failed");
  });

  it("concurrent claims converge: two tryAutoRefund calls → one send", async () => {
    const stores = createInMemoryReceiptPullStores();
    let sends = 0;
    const svc = createRefundService({
      log: createPrismaRefundLog(stores.refundRecords),
      autoEnabled: () => true,
      send: async () => {
        sends++;
        return `0x${"cc".repeat(32)}` as `0x${string}`;
      },
    });
    const rec = await svc.recordRefund({
      payer: PAYER as `0x${string}`,
      amountAtomic: "1000000",
      paymentTx: TX,
      reason: "refusal",
      network: NETWORK,
      nonce: TX,
    });
    await Promise.all([svc.tryAutoRefund(rec), svc.tryAutoRefund(rec)]);
    expect(sends).toBe(1);
  });
});
