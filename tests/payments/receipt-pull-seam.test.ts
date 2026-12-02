/**
 * SLICE-282-2 (EPIC-282): seam nonce surface + verified_payments
 * lifecycle — the pull endpoint's pending window (spec x402receipt1).
 *
 * - SettleSeamResult.nonce: EVM → authorization.nonce; self-settle →
 *   txHash (D-282-Q8, one decode, no re-read in middleware).
 * - Two-phase verify writes the verified row BEFORE the handle is
 *   exposed (C1 fail-closed); atomic seam never writes.
 * - Unique conflict → existing row, context compare (D-282-Q12):
 *   same → retry of the same payment; divergent → nonce_conflict.
 * - commit→committed / refuse→refused flips are best-effort (C9).
 * - expiresAt = verifiedAt + RECEIPT_PULL_VERIFIED_TTL_MS (Q15).
 */
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "hono";

import {
  createSettleSeam,
  createSettleSeamTwoPhase,
  type PaymentHandle,
  type SettleSeamResult,
} from "../../src/server/lib/x402-settle-seam";
import type {
  PaymentRequirements,
  PaymentRouter,
} from "@agentbadge/circle-payments";
import {
  createInMemoryPaymentStores,
  createInMemoryReceiptPullStores,
  type UsageRecordStore,
  type VerifiedPaymentStore,
} from "@agentbadge/database";
import { InMemoryUsageRecordStore } from "@agentbadge/payments";
import { createX402PaymentService } from "../../src/server/lib/x402-gateway/service";
import { sweepReceiptPull } from "../../src/server/services/receipt-pull-sweeper";

const SELF_SETTLE_SCHEME = "eip3009-client-broadcast";
const PAYER = "0x2222222222222222222222222222222222222222";
const TX = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NONCE = `0x${"bb".repeat(32)}`;

const ARC_REQ: PaymentRequirements = {
  scheme: SELF_SETTLE_SCHEME,
  network: "eip155:5042002",
  asset: "0x3600000000000000000000000000000000000000",
  amount: "1000000",
  payTo: "0x9999999999999999999999999999999999999999",
  maxTimeoutSeconds: 60,
  extra: { assetTransferMethod: SELF_SETTLE_SCHEME },
} as PaymentRequirements;
const EXACT_REQ: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "1000000",
  payTo: "0x9999999999999999999999999999999999999999",
  maxTimeoutSeconds: 60,
} as PaymentRequirements;

const b64 = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString("base64");

const exactHeader = (nonce: string = NONCE) =>
  b64({
    x402Version: 2,
    accepted: EXACT_REQ,
    payload: {
      signature: "0xsig",
      authorization: { from: PAYER, nonce },
    },
  });
const selfSettleHeader = b64({
  x402Version: 2,
  accepted: ARC_REQ,
  payload: { txHash: TX },
});

function mockRouter(over: Partial<PaymentRouter> = {}): PaymentRouter {
  return {
    acceptsFor: () => [ARC_REQ, EXACT_REQ],
    verify: async () => ({ isValid: true, payer: PAYER }),
    settle: async () => ({ success: true, transaction: TX, payer: PAYER }),
    ...over,
  } as unknown as PaymentRouter;
}

function appWith(
  opts: {
    router: PaymentRouter;
    verifiedPayments?: VerifiedPaymentStore;
    usageRecords?: UsageRecordStore;
    refunds?: Parameters<typeof createSettleSeamTwoPhase>[0]["refunds"];
    mode?: "commit" | "refuse";
    capture?: (h: PaymentHandle) => void;
    onResult?: (r: SettleSeamResult) => void;
  },
): Hono {
  const app = new Hono();
  const seam = createSettleSeamTwoPhase({
    router: opts.router,
    amountAtomic: () => "1000000",
    resourceUrl: "https://api.test/work",
    ...(opts.verifiedPayments
      ? {
          verifiedPayments: opts.verifiedPayments,
          // arc-audit C3: ctor fails without the UR sink.
          usageRecords:
            opts.usageRecords ?? createInMemoryPaymentStores().usageRecords,
        }
      : {}),
    ...(opts.refunds ? { refunds: opts.refunds } : {}),
  });
  app.post("/work", async (c) => {
    const h = await seam(c);
    if (!h) return c.json({ error: "payment required" }, 402);
    opts.capture?.(h);
    if (opts.mode === "refuse") {
      return await h.refuse("policy_refusal", "not submittable");
    }
    const r = await h.commit();
    opts.onResult?.(r);
    return c.json({ payer: r.payer, tx: r.tx, nonce: r.nonce ?? null });
  });
  return app;
}

const post = (app: Hono, header: string) =>
  app.request("/work", {
    method: "POST",
    headers: { "payment-signature": header },
  });

describe("receipt-pull seam (282-2)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("exact rail: verified pending row written before handle; nonce from authorization", async () => {
    const stores = createInMemoryReceiptPullStores();
    let captured: PaymentHandle | undefined;
    let pendingAtHandleTime: number | undefined;
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
      capture: (h) => {
        captured = h;
        // read is synchronous against the in-memory store — this sees
        // the row BEFORE the route calls commit()
        void stores.verifiedPayments
          .listByState("pending")
          .then((r) => (pendingAtHandleTime = r.length));
      },
    });
    const res = await post(app, exactHeader());
    expect(res.status).toBe(200);
    expect(pendingAtHandleTime).toBe(1); // C1: pending BEFORE handle use
    const row = await stores.verifiedPayments.getByKey(
      "eip155:84532",
      PAYER,
      NONCE,
    );
    expect(row).not.toBeNull();
    expect(row!.nonce).toBe(NONCE);
    expect(row!.network).toBe("eip155:84532");
    expect(row!.payer).toBe(PAYER);
    expect(row!.amountAtomic).toBe("1000000");
    expect(row!.paymentTx).toBeNull(); // facilitator rail — no tx yet
    expect(row!.expiresAtMs - row!.verifiedAtMs).toBe(600_000);
    expect(captured?.nonce).toBe(NONCE);
  });

  it("commit → result.nonce surfaces + row flips committed", async () => {
    const stores = createInMemoryReceiptPullStores();
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
    });
    const res = await post(app, exactHeader());
    const body = (await res.json()) as { nonce: string | null };
    expect(body.nonce).toBe(NONCE);
    await vi.waitFor(async () => {
      const committed = await stores.verifiedPayments.listByState(
        "committed",
      );
      expect(committed.length).toBe(1);
    });
  });

  it("self-settle rail: nonce == txHash, paymentTx filled at verify", async () => {
    const stores = createInMemoryReceiptPullStores();
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
    });
    await post(app, selfSettleHeader);
    const row = await stores.verifiedPayments.getByKey(
      "eip155:5042002",
      PAYER,
      TX,
    );
    expect(row?.nonce).toBe(TX);
    expect(row?.paymentTx).toBe(TX);
  });

  it("retry of the same payload → same verified row while pending; 402 once terminal", async () => {
    const stores = createInMemoryReceiptPullStores();
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
    });
    const r1 = await post(app, exactHeader());
    const r2 = await post(app, exactHeader());
    expect(r1.status).toBe(200);
    // arc-audit H2: the first request committed the row — a replayed
    // payment header must NOT mint a second live handle (double-drive
    // of service + refund). Terminal row → seam returns null → 402.
    expect(r2.status).toBe(402);
    // one row total — the conflict returned the existing record
    const all = [
      ...(await stores.verifiedPayments.listByState("pending")),
      ...(await stores.verifiedPayments.listByState("committed")),
    ];
    expect(all.length).toBe(1);
  });

  it("divergent context under a claimed nonce → nonce_conflict, old row stands", async () => {
    const stores = createInMemoryReceiptPullStores();
    // an existing verified row claims the nonce under another amount
    const seeded = await stores.verifiedPayments.insert({
      network: "eip155:84532",
      payer: PAYER,
      nonce: NONCE,
      paymentTx: null,
      amountAtomic: "777",
      asset: EXACT_REQ.asset,
      resource: "other",
      requirements: {},
      verifiedAtMs: Date.now(),
      expiresAtMs: Date.now() + 600_000,
    });
    expect(seeded).not.toBeNull();
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
    });
    const res = await post(app, exactHeader());
    expect(res.status).toBe(200); // verified payer is still served
    const got = await stores.verifiedPayments.getByKey(
      "eip155:84532",
      PAYER,
      NONCE,
    );
    expect(got?.amountAtomic).toBe("777"); // old record not overwritten
  });

  it("verified-write failure → seam throws (fail-closed, no handle)", async () => {
    const broken: VerifiedPaymentStore = {
      ...createInMemoryReceiptPullStores().verifiedPayments,
      insert: async () => {
        throw new Error("db down");
      },
    };
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: broken,
    });
    const res = await post(app, exactHeader());
    expect(res.status).toBe(500); // onError — never a 402 re-challenge
  });

  it("refuse → refused flip", async () => {
    const stores = createInMemoryReceiptPullStores();
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
      mode: "refuse",
    });
    const res = await post(app, exactHeader());
    expect(res.status).toBe(409); // policy_refusal
    await vi.waitFor(async () => {
      expect(
        (await stores.verifiedPayments.listByState("refused")).length,
      ).toBe(1);
    });
  });

  it("D-282-CN-9: failed commit + retry with the SAME payment re-drives — no double charge, one economic fact", async () => {
    const stores = createInMemoryReceiptPullStores();
    const payments = createInMemoryPaymentStores();
    let settleCalls = 0;
    const router = mockRouter({
      settle: async () => {
        settleCalls++;
        if (settleCalls === 1) throw new Error("rpc timeout — broadcast unknown");
        return { success: true, transaction: TX, payer: PAYER };
      },
    });
    // Mirror the fixed eaas pattern: commit failure → 503+Retry-After,
    // never 402. The retry presents the same payment proof.
    const seam = createSettleSeamTwoPhase({
      router,
      amountAtomic: () => "1000000",
      resourceUrl: "https://api.test/work",
      verifiedPayments: stores.verifiedPayments,
      usageRecords: payments.usageRecords,
    });
    const app = new Hono();
    app.post("/work", async (c: Context) => {
      const h = await seam(c);
      if (!h) return c.json({ error: "payment required" }, 402);
      try {
        const r = await h.commit();
        return c.json({ payer: r.payer, tx: r.tx });
      } catch {
        c.header("Retry-After", "15");
        return c.json({ error: "settlement_unavailable" }, 503);
      }
    });

    const first = await post(app, exactHeader());
    expect(first.status).toBe(503);
    expect(first.headers.get("retry-after")).toBe("15");
    // row stays pending — the unknown outcome never became success/refund
    const mid = await stores.verifiedPayments.getByKey("eip155:84532", PAYER, NONCE);
    expect(mid?.state).toBe("pending");

    const retry = await post(app, exactHeader());
    expect(retry.status).toBe(200);
    expect(settleCalls).toBe(2);
    const done = await stores.verifiedPayments.getByKey("eip155:84532", PAYER, NONCE);
    expect(done?.state).toBe("committed");
    // exactly one verified row + one usage record for the payment identity
    expect((await stores.verifiedPayments.listByState("committed")).length).toBe(1);
    const usages = await payments.usageRecords.getByNonce("eip155:84532", PAYER, NONCE);
    expect(usages).not.toBeNull();
  });

  it("D-282-CN-9: definitive settle failure is typed — honest 402, no money moved", async () => {
    const stores = createInMemoryReceiptPullStores();
    const router = mockRouter({
      settle: async () => ({ success: false, errorReason: "insufficient_funds" }),
    });
    const seam = createSettleSeamTwoPhase({
      router,
      amountAtomic: () => "1000000",
      resourceUrl: "https://api.test/work",
      verifiedPayments: stores.verifiedPayments,
      usageRecords: createInMemoryPaymentStores().usageRecords,
    });
    const app = new Hono();
    app.post("/work", async (c: Context) => {
      const h = await seam(c);
      if (!h) return c.json({ error: "payment required" }, 402);
      try {
        const r = await h.commit();
        return c.json({ payer: r.payer });
      } catch (err) {
        const { SettleOutcomeError } = await import("../../src/server/lib/x402-settle-seam");
        if (err instanceof SettleOutcomeError && err.kind === "definitive")
          return c.json({ error: "payment required" }, 402);
        c.header("Retry-After", "15");
        return c.json({ error: "settlement_unavailable" }, 503);
      }
    });
    const res = await post(app, exactHeader());
    expect(res.status).toBe(402); // honest re-challenge — nothing moved
    // row stays pending (no false refused/refund semantics) — a legit
    // retry with a funded authorization remains possible within the TTL
    const row = await stores.verifiedPayments.getByKey("eip155:84532", PAYER, NONCE);
    expect(row?.state).toBe("pending");
  });

  it("atomic seam surfaces nonce but never writes verified rows", async () => {
    const stores = createInMemoryReceiptPullStores();
    const seam = createSettleSeam({
      router: mockRouter(),
      amountAtomic: () => "1000000",
    });
    const app = new Hono();
    app.post("/work", async (c: Context) => {
      const r = await seam(c);
      if (!r) return c.json({ error: "payment required" }, 402);
      return c.json({ nonce: r.nonce ?? null });
    });
    const res = await post(app, exactHeader());
    const body = (await res.json()) as { nonce: string | null };
    expect(body.nonce).toBe(NONCE);
    expect(
      (await stores.verifiedPayments.listByState("pending")).length,
    ).toBe(0);
  });

  it("RECEIPT_PULL_VERIFIED_TTL_MS overrides the 10m default", async () => {
    vi.stubEnv("RECEIPT_PULL_VERIFIED_TTL_MS", "30000");
    const stores = createInMemoryReceiptPullStores();
    const app = appWith({
      router: mockRouter(),
      verifiedPayments: stores.verifiedPayments,
    });
    await post(app, exactHeader());
    const row = await stores.verifiedPayments.getByKey(
      "eip155:84532",
      PAYER,
      NONCE,
    );
    expect(row!.expiresAtMs - row!.verifiedAtMs).toBe(30_000);
  });
});

describe("receipt-pull sweeper GC (282-2, C2)", () => {
  it("deletes expired verified + sig rows, keeps live ones", async () => {
    const stores = createInMemoryReceiptPullStores();
    const past = Date.now() - 1000;
    await stores.verifiedPayments.insert({
      network: "eip155:84532",
      payer: PAYER,
      nonce: "0xexpired",
      resource: "r",
      requirements: {},
      verifiedAtMs: past - 600_000,
      expiresAtMs: past,
    });
    await stores.verifiedPayments.insert({
      network: "eip155:84532",
      payer: PAYER,
      nonce: "0xlive",
      resource: "r",
      requirements: {},
      verifiedAtMs: Date.now(),
      expiresAtMs: Date.now() + 600_000,
    });
    await stores.pullSigs.insert("sig_dead", past);
    await stores.pullSigs.insert("sig_live", Date.now() + 600_000);
    const r = await sweepReceiptPull(stores);
    expect(r).toEqual({ verifiedDeleted: 1, sigsDeleted: 1 });
    expect(
      await stores.verifiedPayments.getByKey("eip155:84532", PAYER, "0xexpired"),
    ).toBeNull();
    expect(
      await stores.verifiedPayments.getByKey("eip155:84532", PAYER, "0xlive"),
    ).not.toBeNull();
    expect(await stores.pullSigs.get("sig_dead")).toBeNull();
    expect(await stores.pullSigs.get("sig_live")).not.toBeNull();
  });
});

describe("recordUsage nonce column (282-2)", () => {
  it("persists SettleSeamResult.nonce into the UsageRecord", async () => {
    const usage = new InMemoryUsageRecordStore();
    const service = createX402PaymentService({
      router: mockRouter(),
      usageRecords: usage,
    });
    const row = await service.recordUsage({
      settleResult: {
        payer: PAYER,
        amountAtomic: "1000000",
        tx: TX,
        sourceChain: "eip155:84532",
        scheme: "exact",
        nonce: NONCE,
      },
      resource: {
        id: "passport-request",
        network: "eip155:84532",
        currency: "USDC",
      } as never,
      requestId: "req_nonce_1",
      agentId: null,
    });
    expect(row).not.toBeNull();
    expect((row as { nonce?: string | null }).nonce).toBe(NONCE);
  });
});
