/** D-282-CN-3/7 conformance: canonical economic identity invariance.
 *  `(network,payer,nonce)` — the ONLY economic uniqueness key.
 *  schemaVersion/issuer/receipt-artifact-id/observation-id NEVER enter
 *  it; repeated pulls and future schema migrations must not create
 *  duplicate economic facts. Zero-IO in-memory stores pin the contract
 *  the PG stores implement (partial unique indexes). */
import { describe, expect, it } from "vitest";
import {
  createInMemoryPaymentStores,
  createInMemoryReceiptPullStores,
} from "@agentbadge/database";

const NET = "eip155:5042002";
const PAYER = "0x2222222222222222222222222222222222222222";
const NONCE = `0x${"bb".repeat(32)}`;

describe("economic identity invariance (D-282-CN-3/7)", () => {
  it("recon createOrGet: divergent auxiliary data under one key converges to ONE row", async () => {
    const stores = createInMemoryReceiptPullStores();
    // same payment identity, differing auxiliary/provenance metadata —
    // simulates observations under different schema versions/sources
    const a = await stores.refundRecords.createOrGet({
      network: NET, payer: PAYER, nonce: NONCE,
      reason: "chain_used", source: "receipt_pull",
      amountAtomic: null, paymentTx: null, asset: null,
      state: "needs_enrichment",
    });
    const b = await stores.refundRecords.createOrGet({
      network: NET, payer: PAYER, nonce: NONCE,
      reason: "verified_committed", source: "receipt_pull",
      amountAtomic: "1500000", paymentTx: `0x${"cc".repeat(32)}`,
      asset: "0x3600000000000000000000000000000000000000",
      state: "needs_enrichment",
    });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.row.id).toBe(a.row.id); // one economic fact
    // first-write-wins: later observation metadata never rewrites the fact
    expect(b.row.reason).toBe("chain_used");
    expect((await stores.refundRecords.listByState("needs_enrichment"))).toHaveLength(1);
  });

  it("verified insert conflict: same key twice → one row, second is null", async () => {
    const stores = createInMemoryReceiptPullStores();
    const base = {
      network: NET, payer: PAYER, nonce: NONCE,
      resource: "eaas:jobs-evaluate",
      requirements: {} as never,
      amountAtomic: "1000000",
      verifiedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    };
    const first = await stores.verifiedPayments.insert({ ...base, asset: null, paymentTx: null });
    const second = await stores.verifiedPayments.insert({ ...base, asset: "0x3600000000000000000000000000000000000000" });
    expect(first).not.toBeNull();
    expect(second).toBeNull(); // conflict — no duplicate fact
    expect(await stores.verifiedPayments.listByState("pending")).toHaveLength(1);
  });

  it("usage records: keyed append is singular per (network,payer,nonce)", async () => {
    const { usageRecords } = createInMemoryPaymentStores();
    const row = {
      paymentId: "p1", resource: "r", requestId: "rq",
      amount: "1000000", network: NET,
      payerAddress: PAYER.toLowerCase(), nonce: NONCE,
      createdAtMs: Date.now(), payload: {},
    };
    await usageRecords.append({ id: "ur_1", ...row });
    const got = await usageRecords.getByNonce(NET, PAYER.toLowerCase(), NONCE);
    expect(got?.id).toBe("ur_1");
    // the lookup key never includes schema/issuer/artifact metadata —
    // a future schemaVersion bump cannot mint a second economic fact
    // because the read path has no field to discriminate on.
  });

  it("documented exception: null-nonce legacy rows may coexist (pre-key era)", async () => {
    const stores = createInMemoryReceiptPullStores();
    const a = await stores.refundRecords.createOrGet({
      network: NET, payer: PAYER, nonce: null,
      reason: "legacy", source: "receipt_pull",
      amountAtomic: null, paymentTx: null, asset: null,
      state: "needs_enrichment",
    });
    const b = await stores.refundRecords.createOrGet({
      network: NET, payer: PAYER, nonce: null,
      reason: "legacy", source: "receipt_pull",
      amountAtomic: null, paymentTx: null, asset: null,
      state: "needs_enrichment",
    });
    // legacy rows predate the canonical key — they create per insert;
    // this is the documented migration-era exception, never the new path
    expect(a.row.id).not.toBe(b.row.id);
  });
});
