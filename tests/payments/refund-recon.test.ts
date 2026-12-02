/** SLICE-282-4 (EPIC-282): refund recon — Prisma-backed RefundLog
 *  create-or-get on (network,payer,nonce) (C11/C17), lookupByPaymentIdentity,
 *  tryAutoRefund CAS. Enrichment-worker coverage lives in
 *  refund-enrichment.test.ts (split under the 5k-token cap). */
import { describe, expect, it } from "vitest";

import { createInMemoryReceiptPullStores } from "@agentbadge/database";
import {
  createMemoryRefundLog,
  createPrismaRefundLog,
  createRefundService,
  lookupByPaymentIdentity,
} from "../../src/server/lib/refund-log";
import {
  AUTH_NONCE,
  NETWORK,
  PAYER,
  reconInsert,
  TX,
} from "./refund-recon-testkit";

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
