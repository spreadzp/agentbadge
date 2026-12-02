/** SLICE-282-3: shared zero-IO testkit for the receipt-pull suites —
 *  split out under the 5k-token file cap. In-memory stores, signed
 *  auth headers, pull helper, fulfillment-evidence fakes. */
import { privateKeyToAccount } from "viem/accounts";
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
import type { ReceiptPullChain } from "../../src/server/lib/x402-receipt/chain";
import { MemoryStore } from "../../src/server/middleware/rate-limit";

export const BUYER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
export const STRANGER_KEY =
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88e2b4ecda4e5"; // secret-scan:allow: anvil test fixture
export const buyer = privateKeyToAccount(BUYER_KEY);
export const stranger = privateKeyToAccount(STRANGER_KEY);

export const NET = "eip155:5042002";
export const NONCE = `0x${"ab".repeat(32)}` as `0x${string}`;
export const ORIGIN = "http://localhost";
export const USDC = "0x3600000000000000000000000000000000000000";

export const b64url = (o: unknown) =>
  Buffer.from(JSON.stringify(o))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export async function authHeader(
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

export function mkApp(over: Partial<Parameters<typeof createX402ReceiptRoutes>[0]> = {}) {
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

export async function pull(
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

export const q = (over: Partial<ReceiptPullQuery> = {}): ReceiptPullQuery => ({
  network: NET,
  payer: buyer.address.toLowerCase(),
  nonce: NONCE,
  ...over,
});

/** D-282-CN-5 conformance helpers: a UsageRecord alone is payment-use
 *  accounting, never delivery proof. Fulfillment evidence comes from
 *  the post-handler x402_fulfillment projection. */
export function fakeLedger(outcome: string | null, usageRecordId = "ur_1") {
  return {
    listBySourceId: async () =>
      outcome === null
        ? []
        : [
            {
              ledgerSeq: 1n,
              createdAtMs: BigInt(Date.now()),
              event: {
                kind: "x402_fulfillment",
                at: new Date().toISOString(),
                payload: {
                  outcome,
                  usageRecordId,
                  observedAt: new Date().toISOString(),
                  httpStatus: outcome === "handler_completed" ? 200 : 502,
                },
              },
            },
          ],
  } as never;
}

export async function seedUsageRow(
  usageRecords: ReturnType<typeof createInMemoryPaymentStores>["usageRecords"],
) {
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
}
