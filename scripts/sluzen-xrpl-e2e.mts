/**
 * EPIC-210-6: Sluzen XRPL testnet e2e against staging /api/sluzen-pilot.
 *
 * Prerequisites:
 *   - staging deployed with SLUZEN_ENABLED=true + SLUZEN_RESOURCE_URL
 *     registered at api-testnet.sluzen.network (xrpl:1 route — trial GATE).
 *   - env: SLUZEN_E2E_BASE_URL (e.g. https://staging.agentbadge.xyz)
 *          SLUZEN_XRPL_SEED   (buyer wallet — rotated testnet faucet seed)
 *          XRPL_NODE          (default wss://s.altnet.rippletest.net:51233)
 *
 * Run: bun --env-file=.env run scripts/sluzen-xrpl-e2e.mts
 *
 * Evidence: unpaid 402 → paid 200 (+txHash) → same signature replay →
 * dedupe (SDK≥1.7.2: same-process replay returns 200 + SAME txHash —
 * no second ledger submit; raw 409 only cross-process/cache-clear).
 * Prints JSON evidence block to paste into evidence/210-6-e2e.md.
 */

import {
  AgentClient,
  signExactPayment,
  decodeChallenge,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  PAYMENT_RESPONSE_HEADER,
} from "@sluzen/sdk";

const BASE = process.env.SLUZEN_E2E_BASE_URL;
const SEED = process.env.SLUZEN_XRPL_SEED;
if (!BASE) throw new Error("SLUZEN_E2E_BASE_URL required");
if (!SEED) throw new Error("SLUZEN_XRPL_SEED required");

const PATH = "/api/sluzen-pilot";
const url = `${BASE.replace(/\/+$/, "")}${PATH}`;

const evidence: Record<string, unknown> = { url, startedAt: new Date().toISOString() };

// --- 1. Unpaid request → 402 + PAYMENT-REQUIRED ------------------------------
const unpaid = await fetch(url);
evidence.unpaid = {
  status: unpaid.status,
  paymentRequired: unpaid.headers.get(PAYMENT_REQUIRED_HEADER)?.slice(0, 120) + "…",
};
if (unpaid.status !== 402) throw new Error(`expected 402, got ${unpaid.status}`);

// --- 2. Auto-negotiated paid request via AgentClient -------------------------
const client = new AgentClient({
  baseUrl: BASE,
  walletSeed: SEED,
  machinePolicy: { maxPriceDrops: 50_000 }, // hard cap 0.05 XRP — fail closed
});
const paid = await client.request(PATH);
evidence.paid = {
  status: paid.status,
  callId: paid.callId,
  challenge: paid.challenge
    ? { currency: paid.challenge.currency, amount: paid.challenge.amount, destination: paid.challenge.destination }
    : undefined,
};
if (paid.status !== 200) throw new Error(`paid request failed: ${paid.status} ${JSON.stringify(paid.data)}`);
evidence.paidBody = paid.data;

// txHash: PAYMENT-RESPONSE header is base64 JSON {success, txHash, network}
const prRaw = paid.paymentResponse;
if (prRaw) {
  try {
    const pr = JSON.parse(Buffer.from(prRaw, "base64").toString("utf8"));
    evidence.txHash = pr.txHash;
    evidence.settleNetwork = pr.network;
  } catch {
    evidence.txHash = `<unparseable PAYMENT-RESPONSE: ${prRaw.slice(0, 60)}>`;
  }
}

// --- 3. Replay: same signature twice → dedupe proof --------------------------
// Server-side facilitatorSettle (SDK≥1.7.2) caches settlements per signature:
// replay → 200 + the SAME txHash in PAYMENT-RESPONSE (no second ledger submit).
// A raw 409 payment_already_settled is also honest dedupe evidence.
const again = await fetch(url);
const challengeB64 = again.headers.get(PAYMENT_REQUIRED_HEADER);
if (again.status !== 402 || !challengeB64) throw new Error("fresh challenge expected");
const signature = await signExactPayment({
  challenge: decodeChallenge(challengeB64),
  walletSeed: SEED,
  node: process.env.XRPL_NODE ?? "wss://s.altnet.rippletest.net:51233",
});
const txHashOf = (h: string | null): string | undefined => {
  try {
    return h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")).txHash : undefined;
  } catch {
    return undefined;
  }
};
const first = await fetch(url, { headers: { [PAYMENT_SIGNATURE_HEADER]: signature } });
const firstTx = txHashOf(first.headers.get(PAYMENT_RESPONSE_HEADER));
evidence.manualFirst = { status: first.status, txHash: firstTx };
const replay = await fetch(url, { headers: { [PAYMENT_SIGNATURE_HEADER]: signature } });
const replayTx = txHashOf(replay.headers.get(PAYMENT_RESPONSE_HEADER));
evidence.replay = {
  status: replay.status,
  txHash: replayTx,
  sameTxHashAsFirst: firstTx != null && replayTx === firstTx,
  body: await replay.json().catch(() => null),
};
// Dedupe is proven by 200+same txHash (SDK cache) or a raw 409. Anything else
// (e.g. 200 with a NEW txHash = double charge) is a red flag.
if (replay.status === 200 && !evidence.replay.sameTxHashAsFirst) {
  evidence.replayWarn = `replay 200 but txHash differs (${firstTx} → ${replayTx}) — possible double submit`;
} else if (replay.status !== 200 && replay.status !== 409) {
  evidence.replayWarn = `unexpected replay status ${replay.status}`;
}

evidence.finishedAt = new Date().toISOString();
evidence.explorer = evidence.txHash
  ? `https://testnet.xrpl.org/transactions/${evidence.txHash}`
  : undefined;

console.log(JSON.stringify(evidence, null, 2));
