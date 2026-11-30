/**
 * SLICE-282-3: receipt-pull endpoint + auth. Zero-IO core drives the
 * verdict matrix on in-memory stores; the 1271 leg runs against a
 * real anvil fixture contract (C5 — no mocks for contract wallets).
 */
import { describe, it, expect, afterAll } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  type Abi,
} from "viem";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  createInMemoryReceiptPullStores,
  createInMemoryPaymentStores,
} from "@agentbadge/database";

import { createX402ReceiptRoutes } from "../../src/server/routes/well-known/x402-receipt";
import {
  buildReceiptPullMessage,
  canonicalAuthJson,
  type ReceiptPullQuery,
} from "../../src/server/lib/x402-receipt/auth";
import {
  createViemAuthChain,
  type ReceiptPullChain,
} from "../../src/server/lib/x402-receipt/chain";
import { MemoryStore } from "../../src/server/middleware/rate-limit";

const BUYER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const STRANGER_KEY =
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88e2b4ecda4e5"; // secret-scan:allow: anvil test fixture
const buyer = privateKeyToAccount(BUYER_KEY);
const stranger = privateKeyToAccount(STRANGER_KEY);

const NET = "eip155:5042002";
const NONCE = `0x${"ab".repeat(32)}` as `0x${string}`;
const ORIGIN = "http://localhost";
const USDC = "0x3600000000000000000000000000000000000000";

const b64url = (o: unknown) =>
  Buffer.from(JSON.stringify(o))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function authHeader(
  account: typeof buyer,
  query: ReceiptPullQuery,
  opts: {
    issuedAt?: number;
    expiresAt?: number;
    challenge?: string | null;
    mode?: "712" | "191";
    origin?: string;
    payerOverride?: string;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = opts.issuedAt ?? now - 5;
  const expiresAt = opts.expiresAt ?? now + 60;
  const challenge = opts.challenge ?? null;
  const origin = opts.origin ?? ORIGIN;
  const q = { ...query, payer: opts.payerOverride ?? query.payer };
  const auth = { issuedAt, expiresAt, challenge, signature: "" };
  const signature =
    opts.mode === "191"
      ? await account.signMessage({
          message: canonicalAuthJson(q, auth, origin),
        })
      : await account.signTypedData(buildReceiptPullMessage(q, auth, origin));
  return b64url({ issuedAt, expiresAt, challenge, signature });
}

function mkApp(over: Partial<Parameters<typeof createX402ReceiptRoutes>[0]> = {}) {
  const stores = createInMemoryReceiptPullStores();
  const usageRecords = createInMemoryPaymentStores().usageRecords;
  const chain: ReceiptPullChain = {
    authorizationState: async () => "unused",
    settlementEvidence: async () => null,
    receiptStatus: async () => null,
  };
  const deps = {
    stores,
    usageRecords,
    chain,
    chainCaip2: NET,
    asset: USDC,
    rl: { source: new MemoryStore(), payer: new MemoryStore(), rpc: new MemoryStore() },
    ...over,
  };
  return { app: createX402ReceiptRoutes(deps), stores, usageRecords, chain, deps };
}

async function pull(
  app: ReturnType<typeof mkApp>["app"],
  query: Partial<ReceiptPullQuery>,
  header?: string,
) {
  const q = new URLSearchParams({
    network: query.network ?? NET,
    payer: query.payer ?? buyer.address.toLowerCase(),
    nonce: query.nonce ?? NONCE,
    ...(query.tx ? { tx: query.tx } : {}),
  });
  const res = await app.fetch(
    new Request(`${ORIGIN}/.well-known/x402-receipt?${q}`, {
      headers: header ? { "X402-Receipt-Auth": header } : {},
    }),
  );
  return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
}

const q = (over: Partial<ReceiptPullQuery> = {}): ReceiptPullQuery => ({
  network: NET,
  payer: buyer.address.toLowerCase(),
  nonce: NONCE,
  ...over,
});

describe("x402-receipt auth", () => {
  it("accepts an EIP-712 signed auth (EOA)", async () => {
    const { app } = mkApp();
    const h = await authHeader(buyer, q());
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
  });

  it("accepts EIP-191 personal_sign over canonical JSON", async () => {
    const { app } = mkApp();
    const h = await authHeader(buyer, q(), { mode: "191" });
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
  });

  it("rejects expired / future / over-wide windows", async () => {
    const { app } = mkApp();
    const now = Math.floor(Date.now() / 1000);
    for (const opts of [
      { expiresAt: now - 1 },
      { issuedAt: now + 120 },
      { issuedAt: now - 400, expiresAt: now + 60 },
    ]) {
      const h = await authHeader(buyer, q(), opts);
      expect((await pull(app, {}, h)).status).toBe(401);
    }
  });

  it("rejects a stranger signature and an origin-bound mismatch", async () => {
    const { app } = mkApp();
    expect(
      (await pull(app, {}, await authHeader(stranger, q()))).status,
    ).toBe(401);
    expect(
      (
        await pull(app, {}, await authHeader(buyer, q(), { origin: "http://evil.example" }))
      ).status,
    ).toBe(401);
  });

  it("rejects ERC-6492 wrapped signatures as unsupported_wallet", async () => {
    const { app } = mkApp();
    const sig = `0x${"11".repeat(65)}${"6492".repeat(16)}`;
    const h = b64url({
      issuedAt: Math.floor(Date.now() / 1000) - 5,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      challenge: null,
      signature: sig,
    });
    expect((await pull(app, {}, h)).status).toBe(401);
  });

  it("rejects replay — same sigHash consumed once", async () => {
    const { app } = mkApp();
    const h = await authHeader(buyer, q());
    expect((await pull(app, {}, h)).status).toBe(200);
    expect((await pull(app, {}, h)).status).toBe(401);
  });

  it("uniform bodies never echo internals", async () => {
    const { app } = mkApp();
    const noHeader = await pull(app, {});
    expect(noHeader.status).toBe(401);
    expect(noHeader.body).toEqual({ error: "unauthorized" });
    const badQuery = await app.fetch(
      new Request(`${ORIGIN}/.well-known/x402-receipt?network=x`),
    );
    expect(badQuery.status).toBe(400);
    expect(await badQuery.json()).toEqual({ error: "invalid_request" });
  });
});

describe("x402-receipt verdicts", () => {
  it("delivered on a UsageRecord row, tx hint never decisive", async () => {
    const { app, usageRecords } = mkApp();
    await usageRecords.append({
      id: "ur_1",
      paymentId: "p1",
      resource: "eaas:jobs-evaluate",
      requestId: "r1",
      amount: "1500000",
      network: NET,
      payerAddress: buyer.address.toLowerCase(),
      nonce: NONCE,
      txHash: `0x${"cc".repeat(32)}`,
      createdAtMs: Date.now(),
      payload: {},
    });
    const h = await authHeader(buyer, q());
    const r = await pull(app, {}, h);
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("delivered");
    expect(r.body.tx).toBe(`0x${"cc".repeat(32)}`);
    expect(r.body.settledAt).toBeTruthy();
    // paymentResponse is the base64 SettleResponse header value.
    const settle = JSON.parse(
      Buffer.from(r.body.paymentResponse, "base64").toString("utf-8"),
    );
    expect(settle.success).toBe(true);
    expect(settle.payer).toBe(buyer.address.toLowerCase());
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

  it("non-probe network with no rows → not_found", async () => {
    const { app } = mkApp();
    const qn = q({ network: "eip155:999" });
    const r = await pull(app, qn, await authHeader(buyer, qn));
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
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

// ---------- ERC-1271 contract wallet — real anvil fixture (C5) ----------

const ANVIL_BIN = `${process.env.HOME}/.foundry/bin/anvil`;
const ANVIL_PORT = 18641;
const ANVIL_RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const ANVIL_CHAIN_ID = 31337;
const ANVIL_NET = `eip155:${ANVIL_CHAIN_ID}`;
// anvil account #0 — deployer only, NOT the payer.
const DEPLOYER_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // secret-scan:allow: anvil well-known test key

const TEST1271_ABI: Abi = [
  {
    type: "constructor",
    inputs: [{ name: "s", type: "address" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
];

// solc 0.8.x --bin output for tests/fixtures/Test1271.sol (contract
// source documented in this file's header comment; bytecode is a
// fixture artifact, regeneration: `solc --bin`).
const TEST1271_BIN =
  "0x60a0604052348015600e575f5ffd5b506040516102f63803806102f6833981016040819052602b91603b565b6001600160a01b03166080526066565b5f60208284031215604a575f5ffd5b81516001600160a01b0381168114605f575f5ffd5b9392505050565b6080516102736100835f395f8181606e015260e401526102735ff3fe608060405234801561000f575f5ffd5b5060043610610034575f3560e01c80631626ba7e14610038578063238ac93314610069575b5f5ffd5b61004b610046366004610180565b6100a8565b6040516001600160e01b031990911681526020015b60405180910390f35b6100907f000000000000000000000000000000000000000000000000000000000000000081565b6040516001600160a01b039091168152602001610060565b60208181015160408084015160608086015183515f80825296810180865289905290861a938101849052908101849052608081018290529091907f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03169060019060a0016020604051602081039080840390855afa158015610133573d5f5f3e3d5ffd5b505050602060405103516001600160a01b031614610159576001600160e01b0319610162565b630b135d3f60e11b5b9695505050505050565b634e487b7160e01b5f52604160045260245ffd5b5f5f60408385031215610191575f5ffd5b82359150602083013567ffffffffffffffff8111156101ae575f5ffd5b8301601f810185136101be575f5ffd5b803567ffffffffffffffff8111156101d8576101d861016c565b604051601f8201601f19908116603f0116810167ffffffffffffffff811182821017156102075761020761016c565b60405281815282820160200187101561021e575f5ffd5b816020840160208301375f60208383010152809350505050925092905056fea264697066735822122019ed3e76b80391af90d4f94fbdf0a9da4fe8e5be06a33e955dbf12c2c64ea42d64736f6c63430008220033" as `0x${string}`;

const anvilAvailable = existsSync(ANVIL_BIN);
let anvil: ChildProcess | null = null;

afterAll(() => {
  anvil?.kill("SIGKILL");
  anvil = null;
});

describe.skipIf(!anvilAvailable)("x402-receipt ERC-1271 (anvil)", () => {
  it("contract-wallet pull verifies via isValidSignature", async () => {
    anvil = spawn(ANVIL_BIN, ["--port", String(ANVIL_PORT), "--silent"], {
      stdio: "ignore",
    });
    const pub = createPublicClient({ transport: http(ANVIL_RPC) });
    const deployer = privateKeyToAccount(DEPLOYER_KEY);
    const wallet = createWalletClient({
      account: deployer,
      transport: http(ANVIL_RPC),
      chain: { id: ANVIL_CHAIN_ID, name: "anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [ANVIL_RPC] } } },
    });
    // wait for anvil
    for (let i = 0; i < 50; i++) {
      try {
        await pub.getChainId();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    // Deploy the fixture contract — signer = buyer EOA.
    const hash = await wallet.deployContract({
      abi: TEST1271_ABI,
      bytecode: TEST1271_BIN,
      args: [buyer.address],
      account: deployer,
      chain: wallet.chain,
    });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    const contractAddr = receipt.contractAddress!;
    expect(receipt.status).toBe("success");

    // Sanity: an empty sig is rejected by the contract over a real
    // eth_call (ecrecover fails → 0xffffffff, not the magic).
    const digest = createHash("sha256").update("x").digest("hex");
    const data = encodeFunctionData({
      abi: TEST1271_ABI,
      functionName: "isValidSignature",
      args: [`0x${digest}` as `0x${string}`, "0x"],
    });
    const raw = await pub.call({ to: contractAddr, data });
    expect(raw.data?.startsWith("0xffffffff")).toBe(true);

    // Pull as the contract wallet — authChain does the real eth_call.
    const { app } = mkApp({
      chainCaip2: ANVIL_NET,
      chain: {
        authorizationState: async () => "unused" as const,
        settlementEvidence: async () => null,
        receiptStatus: async () => null,
      },
      authChain: createViemAuthChain({ client: pub }),
    });
    const cq = q({ network: ANVIL_NET, payer: contractAddr.toLowerCase() });
    const h = await authHeader(buyer, cq);
    const r = await pull(app, cq, h);
    expect(r.status).toBe(200);
    expect(r.body.verdict).toBe("not_found");
    expect(r.body.payer).toBe(contractAddr.toLowerCase());
  }, 30_000);
});
