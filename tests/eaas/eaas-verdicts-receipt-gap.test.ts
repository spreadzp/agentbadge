/**
 * SLICE-234-47 regression: paid POST /api/eaas/verdicts must ride the
 * two-phase settle seam so the receipt-pull endpoint never answers
 * not_found for paid+delivered work.
 *
 * Gap being closed (prod F6, dogfood-282): the legacy atomic
 * paymentForPrice middleware settled without writing verified_payments
 * or UsageRecord — the pull lookup key (network,payer,nonce) never
 * landed anywhere.
 *
 * AC coverage:
 *  1. sync paid verdict → exactly one UsageRecord + committed verified
 *     row keyed (network,payer,nonce); legacy middleware NOT called
 *  2. same-nonce replay → no second UsageRecord, no second settle
 *  3. no payment-signature → 402, zero rows, zero router calls
 *  4. verdict-issuance failure → refuse (charged:false), no UsageRecord
 *  5. async mode → commit before the 202 (charged-at-accept contract)
 */
import { describe, it, expect, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import type {
  PaymentRequirements,
  PaymentRouter,
} from "@agentbadge/circle-payments";
import {
  createInMemoryPaymentStores,
  createInMemoryReceiptPullStores,
} from "@agentbadge/database";

import { createEaasRoutes } from "../../src/server/routes/eaas/eaas-api";
import { createVerdictSigner } from "../../src/server/lib/eaas/verdict";
import { createJsonVerdictStore } from "../../src/server/lib/eaas/store";
import { createJsonRequestStore } from "../../src/server/lib/eaas/requests";
import { createSettleSeamTwoPhase } from "../../src/server/lib/x402-settle-seam";
import type { PaymentMiddleware } from "../../src/server/routes/identity/identity";

const CHAIN_ID = 5042002;
const NET = "eip155:5042002";
const PAYER = "0x2222222222222222222222222222222222222222";
const TX = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NONCE = `0x${"bb".repeat(32)}`;

const EXACT_REQ: PaymentRequirements = {
  scheme: "exact",
  network: NET,
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "10000",
  payTo: "0x9999999999999999999999999999999999999999",
  maxTimeoutSeconds: 60,
} as PaymentRequirements;

const b64 = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString("base64");

const paidHeader = (nonce: string = NONCE) =>
  b64({
    x402Version: 2,
    accepted: EXACT_REQ,
    payload: { signature: "0xsig", authorization: { from: PAYER, nonce } },
  });

function mockRouter(calls: { verify: number; settle: number }): PaymentRouter {
  return {
    acceptsFor: () => [EXACT_REQ],
    verify: async () => {
      calls.verify++;
      return { isValid: true, payer: PAYER };
    },
    settle: async () => {
      calls.settle++;
      return { success: true, transaction: TX, payer: PAYER };
    },
  } as unknown as PaymentRouter;
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function mkApp(opts: { signerThrows?: boolean; async?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "eaas-234-47-"));
  dirs.push(dir);
  const store = createJsonVerdictStore(join(dir, "v.json"));
  const payments = createInMemoryPaymentStores();
  const receiptPull = createInMemoryReceiptPullStores();
  const calls = { verify: 0, settle: 0 };
  const router = mockRouter(calls);
  const legacyCalls: string[] = [];

  const baseSigner = createVerdictSigner(Wallet.createRandom().privateKey, CHAIN_ID);
  const signer = opts.signerThrows
    ? { ...baseSigner, sign: async () => { throw new Error("signer down"); } }
    : baseSigner;

  const seamForPrice = () =>
    createSettleSeamTwoPhase({
      router,
      amountAtomic: () => "10000",
      description: "EaaS verdict",
      verifiedPayments: receiptPull.verifiedPayments,
      usageRecords: payments.usageRecords,
    });

  const app = new Hono();
  app.onError((e, c) => {
    console.error("eaas-234-47 test error:", e);
    return c.json({ error: String(e) }, 500);
  });
  app.route(
    "/",
    createEaasRoutes({
      paymentForPrice: (priceUsd): PaymentMiddleware => {
        const mw = async (c: never, next: () => Promise<void>) => {
          legacyCalls.push(priceUsd);
          return next();
        };
        return mw as unknown as PaymentMiddleware;
      },
      seamForPrice,
      verdictUsd: "$0.01",
      scanUsd: "$0.05",
      maxBytes: 1024,
      rateRpm: 60,
      signer: signer as typeof baseSigner,
      store,
      ...(opts.async
        ? {
          async_: {
            store: createJsonRequestStore(join(dir, "req.json")),
            metrics: {
              startedAt: Date.now(),
              observeVerdict: () => {},
              observeWebhook: () => {},
              snapshot: () => ({
                uptimeSec: 0,
                verdicts: { count: 0, avgLatencyMs: 0 },
                webhooks: { delivered: 0, failed: 0, deliveryRate: 1 },
              }),
            },
            webhook: { secret: "test", fetchFn: (async () => new Response("ok")) as unknown as typeof fetch },
            timeoutSec: 5,
          },
        }
        : {}),
    }),
  );
  return { app, payments, receiptPull, calls, legacyCalls };
}

const BODY = {
  policy: "deliverable-present",
  deliverable: { data: { a: 1 } },
};

const post = (app: Hono, headers: Record<string, string> = {}, body: unknown = BODY) =>
  app.request("/api/eaas/verdicts", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("SLICE-234-47: verdicts ride the two-phase seam — receipt-pull coverage", () => {
  it("sync paid verdict → one UsageRecord + committed verified row keyed (network,payer,nonce)", async () => {
    const { app, payments, receiptPull, calls, legacyCalls } = mkApp();
    const res = await post(app, { "payment-signature": paidHeader() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.artifact).toBeTruthy();

    const usage = await payments.usageRecords.getByNonce(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(usage).toBeTruthy();
    expect(usage!.txHash).toBe(TX);
    const verified = await receiptPull.verifiedPayments.getByKey(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(verified).toBeTruthy();
    expect(verified!.state).toBe("committed");
    expect(calls).toEqual({ verify: 1, settle: 1 });
    // the migration itself: legacy atomic middleware must not run
    expect(legacyCalls).toEqual([]);
  });

  it("same-nonce replay → no second UsageRecord, no second settle", async () => {
    const { app, payments, calls } = mkApp();
    const first = await post(app, { "payment-signature": paidHeader() });
    expect(first.status).toBe(200);
    const second = await post(app, { "payment-signature": paidHeader() });
    expect(second.status).not.toBe(200);
    expect(calls.settle).toBe(1);
    const rows = await payments.usageRecords.listByPayment(TX);
    expect(rows.length).toBeLessThanOrEqual(1);
  });

  it("no payment-signature → 402 with zero rows and zero router calls", async () => {
    const { app, payments, receiptPull, calls } = mkApp();
    const res = await post(app);
    expect(res.status).toBe(402);
    expect(calls).toEqual({ verify: 0, settle: 0 });
    const usage = await payments.usageRecords.getByNonce(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(usage).toBeNull();
    const verified = await receiptPull.verifiedPayments.getByKey(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(verified).toBeNull();
  });

  it("verdict-issuance failure → charged:false refusal, no UsageRecord, verified row refused", async () => {
    const { app, payments, receiptPull, calls } = mkApp({ signerThrows: true });
    const res = await post(app, { "payment-signature": paidHeader() });
    const body = await res.json();
    expect(body.charged).toBe(false);
    const usage = await payments.usageRecords.getByNonce(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(usage).toBeNull();
    const verified = await receiptPull.verifiedPayments.getByKey(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(verified!.state).toBe("refused");
    expect(calls.settle).toBe(0);
  });

  it("async mode → payment committed before the 202 (charged-at-accept)", async () => {
    const { app, payments, calls } = mkApp({ async: true });
    const res = await post(app, { "payment-signature": paidHeader() }, { ...BODY, async: true });
    expect(res.status).toBe(202);
    // charged-at-accept: settle + usage row already landed at response time
    expect(calls.settle).toBe(1);
    const usage = await payments.usageRecords.getByNonce(NET, PAYER.toLowerCase(), NONCE.toLowerCase());
    expect(usage).toBeTruthy();
  });
});
