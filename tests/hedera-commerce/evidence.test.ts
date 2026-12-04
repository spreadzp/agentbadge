import { describe, expect, it } from "vitest";
import type { SettleResultContext } from "@x402/core/server";
import {
  MemoryHederaEvidenceStore,
  persistSettlementEvidence,
} from "../../src/server/lib/hedera-commerce/evidence";
import {
  createSettlementEvidenceHook,
  evidenceFromSettleContext,
} from "../../src/server/lib/hedera-commerce/settlement-hook";
import {
  mirrorTransactionId,
  sweepHederaEvidenceOnce,
  verifyMirrorSettlement,
} from "../../src/server/lib/hedera-commerce/reconcile";
import { rowToEvidenceFixture } from "./fixtures";

function settleContext(): SettleResultContext {
  return {
    paymentPayload: {
      x402Version: 2,
      accepted: {
        scheme: "exact",
        network: "hedera:testnet",
        asset: "0.0.0",
        amount: "100000",
        payTo: "0.0.5266613",
        maxTimeoutSeconds: 60,
        extra: {},
      },
      payload: { payer: "0.0.9735035" },
    },
    requirements: {
      scheme: "exact",
      network: "hedera:testnet",
      asset: "0.0.0",
      amount: "100000",
      payTo: "0.0.5266613",
      maxTimeoutSeconds: 60,
      extra: {},
    },
    declaredExtensions: {},
    phase: "after-handler",
    transportContext: {
      request: {
        path: "/api/v1/hedera-commerce/ping-paid",
        method: "GET",
        adapter: {},
      },
    },
    result: {
      success: true,
      transaction: "0.0.7162784@1796323456.322164856",
      network: "hedera:testnet",
      payer: "0.0.9735035",
    },
  } as unknown as SettleResultContext;
}

describe("hedera settlement evidence", () => {
  it("converts settle context to a provider-reported uncertain row", () => {
    const evidence = evidenceFromSettleContext(settleContext());
    expect(evidence).toMatchObject({
      network: "hedera:testnet",
      settleTxId: "0.0.7162784@1796323456.322164856",
      payerAccountId: "0.0.9735035",
      payTo: "0.0.5266613",
      asset: "0.0.0",
      amountAtomic: "100000",
      skuId: "hedera:ping-paid",
    });
    expect(evidence.requestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records exactly once by (network, settleTxId)", async () => {
    const store = new MemoryHederaEvidenceStore();
    const hook = createSettlementEvidenceHook(store);
    const ctx = settleContext();
    await hook(ctx);
    await hook(ctx);
    const rows = await store.listAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "uncertain", proofStatus: "provider_reported" });
  });

  it("write failure is queued and does not throw back into settlement", async () => {
    const inner = new MemoryHederaEvidenceStore();
    inner.record = () => Promise.reject(new Error("db down"));
    await expect(persistSettlementEvidence(inner, rowToEvidenceFixture())).resolves.toBeUndefined();
    const failures = await inner.listWriteFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toBe("db down");
  });

  it("converts Hedera SDK transaction id to mirror-node id", () => {
    expect(mirrorTransactionId("0.0.7162784@1796323456.322164856"))
      .toBe("0.0.7162784-1796323456-322164856");
  });

  it("verifies exact payer/payTo HBAR transfer in mirror response", () => {
    const row = rowToEvidenceFixture();
    const verification = verifyMirrorSettlement(row, {
      transactions: [{
        transaction_id: mirrorTransactionId(row.settleTxId),
        result: "SUCCESS",
        transfers: [
          { account: row.payTo, amount: Number(row.amountAtomic) },
          { account: row.payerAccountId!, amount: -Number(row.amountAtomic) },
        ],
      }],
    });
    expect(verification.ok).toBe(true);
  });

  it("sweep moves uncertain evidence to verifier_confirmed", async () => {
    const store = new MemoryHederaEvidenceStore();
    const row = rowToEvidenceFixture();
    await store.record(row);
    const result = await sweepHederaEvidenceOnce(store, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          transactions: [{
            transaction_id: mirrorTransactionId(row.settleTxId),
            result: "SUCCESS",
            transfers: [
              { account: row.payTo, amount: Number(row.amountAtomic) },
              { account: row.payerAccountId!, amount: -Number(row.amountAtomic) },
            ],
          }],
        }),
      }),
    });
    expect(result).toEqual({ checked: 1, confirmed: 1, failed: 0 });
    const rows = await store.listAll();
    expect(rows[0]).toMatchObject({ state: "confirmed", proofStatus: "verifier_confirmed" });
  });
});
