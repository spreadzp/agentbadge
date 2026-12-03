/** SLICE-282-3/6 + D-282-CN semantic alignment: verdict matrix —
 *  conservative projections over typed claims. Split from
 *  x402-receipt-pull.test.ts under the 5k-token cap. */
import { describe, it, expect } from "vitest";
import {
  authHeader,
  b64url,
  buyer,
  fakeLedger,
  mkApp,
  NET,
  NONCE,
  ORIGIN,
  pull,
  q,
  seedUsageRow,
  USDC,
} from "./x402-receipt-testkit";

describe("x402-receipt verdicts", () => {
  it("UsageRecord WITHOUT fulfillment evidence → conservative pending (D-282-CN-5)", async () => {
    const { app, usageRecords } = mkApp({ econLedger: fakeLedger(null) });
    await seedUsageRow(usageRecords);
    const h = await authHeader(buyer, q());
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
    // settled + fulfillment unknown must never be delivered/credited.
    expect(r.body.verdict).toBe("pending");
    expect(r.retryAfter).toBe("15");
    expect(r.body.schemaVersion).toBe("1");
    expect(r.body.claimType).toBe("agentbadge.x402-payment-evidence");
    const byType = Object.fromEntries(
      r.body.claims.map((cl: { type: string; outcome: string }) => [cl.type, cl.outcome]),
    );
    expect(byType.payment_execution).toBe("VALID");
    expect(byType.settlement).toBe("VALID");
    expect(byType.usage_accounting).toBe("VALID");
    expect(byType.fulfillment).toBe("INDETERMINATE");
  });

  it("delivered only with handler_completed fulfillment evidence (D-282-CN-5)", async () => {
    const { app, usageRecords } = mkApp({
      econLedger: fakeLedger("handler_completed"),
    });
    await seedUsageRow(usageRecords);
    const h = await authHeader(buyer, q());
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("delivered");
    expect(r.body.tx).toBe(`0x${"cc".repeat(32)}`);
    const fulfillment = r.body.claims.find(
      (cl: { type: string }) => cl.type === "fulfillment",
    );
    expect(fulfillment.outcome).toBe("VALID");
    expect(fulfillment.source).toBe("x402_fulfillment");
    expect(fulfillment.observedAt).toBeTruthy();
    // D-282-CN-11: no synthetic paymentResponse artifact, no
    // unqualified settledAt — observation time lives in the claims.
    expect(r.body.paymentResponse).toBeUndefined();
    expect(r.body.settledAt).toBeUndefined();
  });

  it("upstream_error fulfillment → credited recon, not delivered (D-282-CN-5/10)", async () => {
    const { app, usageRecords, stores } = mkApp({
      econLedger: fakeLedger("upstream_error"),
    });
    await seedUsageRow(usageRecords);
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("credited");
    expect(r.body.credit.status).toBe("needs_enrichment");
    const row = await stores.refundRecords.getByKey(
      NET,
      buyer.address.toLowerCase(),
      NONCE,
    );
    expect(row?.reason).toBe("fulfillment_upstream_error");
    // repeated pull must not create a second economic fact (D-282-CN-7)
    // distinct signature (identical signed claims = same sigHash = replay)
    const h2 = await authHeader(buyer, q(), {
      expiresAt: Math.floor(Date.now() / 1000) + 61,
    });
    const r2 = await pull(app, {}, h2);
    expect(r2.body.credit.status).toBe("needs_enrichment");
    const rows = await stores.refundRecords.listByState("needs_enrichment");
    expect(rows.filter((x) => x.nonce === NONCE)).toHaveLength(1);
  });

  it("pending on a live verified row + Retry-After", async () => {
    const { app, stores } = mkApp();
    await stores.verifiedPayments.insert({
      network: NET,
      payer: buyer.address.toLowerCase(),
      nonce: NONCE,
      resource: "eaas:jobs-evaluate",
      requirements: {} as never,
      amountAtomic: "1500000",
      asset: USDC,
      verifiedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("pending");
    expect(r.retryAfter).toBe("15");
  });

  it("committed without UR → credited + recon row once", async () => {
    const { app, stores } = mkApp();
    await stores.verifiedPayments.insert({
      network: NET,
      payer: buyer.address.toLowerCase(),
      nonce: NONCE,
      resource: "eaas:jobs-evaluate",
      requirements: {} as never,
      amountAtomic: "1500000",
      asset: USDC,
      verifiedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });
    await stores.verifiedPayments.transition(
      (await stores.verifiedPayments.getByKey(NET, buyer.address.toLowerCase(), NONCE))!.id,
      "pending",
      "committed",
      { paymentTx: `0x${"dd".repeat(32)}` },
    );
    // Two concurrent pulls with distinct sigs — one recon row serves
    // both (createOrGet keyed dedupe, C11).
    const h1 = await authHeader(buyer, q(), { issuedAt: Math.floor(Date.now() / 1000) - 6 });
    const h2 = await authHeader(buyer, q());
    const [r1, r2] = await Promise.all([
      pull(app, {}, h1),
      pull(app, {}, h2),
    ]);
    expect(r1.body.verdict).toBe("credited");
    expect(r2.body.verdict).toBe("credited");
    // arc-audit C3: committed-without-UR seeds needs_enrichment — the
    // worker re-checks delivery evidence before promotion, never a
    // sendable pending refund for already-delivered work.
    const rows = await stores.refundRecords.listByState("needs_enrichment");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe("verified_committed");
    expect(r1.body.credit.status).toBe("needs_enrichment");
  });

  it("refused → keyed refund row resolves the credit", async () => {
    const { app, stores } = mkApp();
    const vp = await stores.verifiedPayments.insert({
      network: NET,
      payer: buyer.address.toLowerCase(),
      nonce: NONCE,
      resource: "eaas:jobs-evaluate",
      requirements: {} as never,
      verifiedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });
    await stores.verifiedPayments.transition(vp!.id, "pending", "refused");
    await stores.refundRecords.createOrGet({
      network: NET,
      payer: buyer.address.toLowerCase(),
      nonce: NONCE,
      amountAtomic: "1500000",
      reason: "refused_eval",
      source: "receipt_pull",
      state: "needs_enrichment",
    });
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("credited");
    expect(r.body.credit.status).toBe("needs_enrichment");
  });

  it("expired pending + chain UNUSED → not_found", async () => {
    const { app, stores } = mkApp();
    await stores.verifiedPayments.insert({
      network: NET,
      payer: buyer.address.toLowerCase(),
      nonce: NONCE,
      resource: "eaas:jobs-evaluate",
      requirements: {} as never,
      verifiedAtMs: Date.now() - 120_000,
      expiresAtMs: Date.now() - 60_000,
    });
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
  });

  it("chain USED with no rows → credited pending (one recon row)", async () => {
    const { app, stores, chain } = mkApp();
    chain.authorizationState = async () => "used";
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("credited");
    expect(r.body.credit.status).toBe("needs_enrichment");
    expect(
      (await stores.refundRecords.listByState("needs_enrichment"))[0]!
        .reason,
    ).toBe("chain_used");
  });

  it("chain RPC down → uniform 503", async () => {
    const { app, chain } = mkApp();
    chain.authorizationState = async () => "unavailable";
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: "service_unavailable" });
  });

  it("rpc bucket 429 without disclosure", async () => {
    const { app, deps } = mkApp({ rlMax: { rpc: 1 } });
    void deps;
    const q1 = q({ nonce: `0x${"11".repeat(32)}` });
    const q2 = q({ nonce: `0x${"22".repeat(32)}` });
    expect((await pull(app, q1, await authHeader(buyer, q1))).status).toBe(200);
    const r2 = await pull(app, q2, await authHeader(buyer, q2));
    expect(r2.status).toBe(429);
    expect(r2.body).toEqual({ error: "rate_limited" });
  });

  it("malformed tx hint → uniform 400", async () => {
    const { app } = mkApp();
    const res = await app.fetch(
      new Request(
        `${ORIGIN}/.well-known/x402-receipt?network=${NET}&payer=${buyer.address}&nonce=${NONCE}&tx=0xdead`,
      ),
    );
    expect(res.status).toBe(400);
  });

  it("unsupported network → explicit 400, never authoritative not_found (D-282-CN-6)", async () => {
    const { app } = mkApp();
    const qn = q({ network: "eip155:999" });
    const r = await pull(app, qn, await authHeader(buyer, qn));
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "unsupported_network" });
  });

  it("supported-network not_found carries typed fresh-probe claims (D-282-CN-6)", async () => {
    const { app } = mkApp();
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
    const byType = Object.fromEntries(
      r.body.claims.map((cl: { type: string; outcome: string }) => [cl.type, cl.outcome]),
    );
    expect(byType.payment_execution).toBe("NOT_FOUND");
    expect(byType.settlement).toBe("NOT_FOUND");
    const execClaim = r.body.claims.find(
      (cl: { type: string }) => cl.type === "payment_execution",
    );
    expect(execClaim.source).toBe("chain.authorizationState");
    expect(execClaim.observedAt).toBeTruthy();
  });

  it("D-282-CN-6: chain transport throw on tx probe → 503, never not_found", async () => {
    const { app } = mkApp({
      chain: {
        authorizationState: async () => "unused",
        settlementEvidence: async () => {
          throw new Error("rpc timeout");
        },
        receiptStatus: async () => null,
      },
    });
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: "service_unavailable" });
  });

  it("broadcast-but-unmined self-settle tx → conservative pending, never not_found", async () => {
    const { app } = mkApp({
      chain: {
        authorizationState: async () => "unused",
        settlementEvidence: async () => ({
          authorizer: buyer.address.toLowerCase() as `0x${string}`,
          amountAtomic: 1_500_000n,
          to: "0x9999999999999999999999999999999999999999" as `0x${string}`,
          nonce: NONCE,
        }),
        receiptStatus: async () => null, // receipt not yet available
      },
    });
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("pending");
    expect(r.retryAfter).toBe("15");
    const exec = r.body.claims.find(
      (cl: { type: string }) => cl.type === "payment_execution",
    );
    expect(exec.outcome).toBe("INDETERMINATE");
  });

  it("repeated pull creates no duplicate economic facts (D-282-CN-7)", async () => {
    const { app, usageRecords, stores } = mkApp({
      econLedger: fakeLedger("handler_completed"),
    });
    await seedUsageRow(usageRecords);
    for (const offset of [0, 1, 2]) {
      const h = await authHeader(buyer, q(), {
        expiresAt: Math.floor(Date.now() / 1000) + 60 + offset,
      });
      const r = await pull(app, {}, h);
      expect(r.status).toBe(200);
      expect(r.body.verdict).toBe("delivered");
    }
    // no recon rows seeded by delivery reads; usage row is singular by key
    const recon = await stores.refundRecords.listByState("needs_enrichment");
    expect(recon).toHaveLength(0);
    expect(await usageRecords.getByNonce(NET, buyer.address.toLowerCase(), NONCE)).not.toBeNull();
  });

  it("arc-audit H1: a recon row answers before the chain probe (swept verified row)", async () => {
    const { app, stores } = mkApp();
    await stores.refundRecords.createOrGet({
      network: NET,
      payer: buyer.address.toLowerCase(),
      nonce: NONCE,
      amountAtomic: "1500000",
      paymentTx: `0x${"dd".repeat(32)}`,
      reason: "refused_eval",
      source: "receipt_pull",
      state: "pending",
    });
    // Chain would say UNUSED — the recon row must still win.
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("credited");
    expect(r.body.credit.status).toBe("pending");
    expect(r.body.tx).toBe(`0x${"dd".repeat(32)}`);
  });

  it("arc-audit H1: self-settle nonce==txHash probes the tx, payee must be payTo", async () => {
    const { app, stores, chain } = mkApp({ payTo: "0x9999999999999999999999999999999999999999" });
    chain.settlementEvidence = async () => ({
      authorizer: buyer.address,
      amountAtomic: 1_500_000n,
      to: "0x9999999999999999999999999999999999999999" as `0x${string}`,
      nonce: `0x${"ee".repeat(32)}` as `0x${string}`,
    });
    chain.receiptStatus = async () => "success";
    const r = await pull(app, {}, await authHeader(buyer, q()));
    expect(r.body.verdict).toBe("credited");
    expect(r.body.credit.status).toBe("needs_enrichment");
    const rows = await stores.refundRecords.listByState("needs_enrichment");
    expect(rows[0]!.paymentTx).toBe(NONCE); // txHash-as-nonce recorded

    // A payment to a third party is NOT our debt → not_found.
    const { app: app2, chain: chain2 } = mkApp({ payTo: "0x9999999999999999999999999999999999999999" });
    chain2.settlementEvidence = async () => ({
      authorizer: buyer.address,
      amountAtomic: 1_500_000n,
      to: "0x5555555555555555555555555555555555555555" as `0x${string}`,
      nonce: `0x${"ee".repeat(32)}` as `0x${string}`,
    });
    chain2.receiptStatus = async () => "success";
    const r2 = await pull(app2, {}, await authHeader(buyer, q()));
    expect(r2.body.verdict).toBe("not_found");
    const byType = Object.fromEntries(
      r2.body.claims.map((cl: { type: string; outcome: string }) => [cl.type, cl.outcome]),
    );
    // Compatibility verdict is seller-local "no receipt/debt"; typed
    // claims must not upgrade that into universal absence of payment.
    expect(byType.payment_execution).toBe("NOT_MAPPABLE");
    expect(byType.settlement).toBe("NOT_MAPPABLE");
  });

  it("arc-audit M7: the tx hint is never persisted or echoed", async () => {
    const { app, stores, chain } = mkApp();
    chain.authorizationState = async () => "used";
    const hint = `0x${"ab".repeat(32)}`;
    const qh = q({ tx: hint });
    const r = await pull(app, qh, await authHeader(buyer, qh));
    expect(r.body.verdict).toBe("credited");
    expect(r.body.tx).toBeUndefined(); // hint is not evidence (C15)
    const rows = await stores.refundRecords.listByState("needs_enrichment");
    expect(rows[0]!.paymentTx).toBeNull(); // not stored as paymentTx
  });

  it("arc-audit M1: fractional/huge envelope values → uniform 401, not 500", async () => {
    const { app } = mkApp();
    for (const envelope of [
      { issuedAt: Math.floor(Date.now() / 1000) + 10.5, expiresAt: Math.floor(Date.now() / 1000) + 60 },
      { issuedAt: Math.floor(Date.now() / 1000) - 5, expiresAt: Math.floor(Date.now() / 1000) - 1 },
      { issuedAt: Math.floor(Date.now() / 1000) + 60, expiresAt: Math.floor(Date.now() / 1000) + 60 },
    ]) {
      const h = b64url({ ...envelope, challenge: null, signature: `0x${"11".repeat(65)}` });
      const r = await pull(app, {}, h);
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "unauthorized" });
    }
  });
});

