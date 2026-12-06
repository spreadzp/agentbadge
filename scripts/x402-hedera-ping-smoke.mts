/**
 * EPIC-283 SLICE-283-2 smoke: validate the Hedera x402 payment challenge.
 *
 * No payer key needed — this proves the public namespace is mounted, returns
 * x402 v2 PAYMENT-REQUIRED, targets Hedera testnet HBAR, and includes the
 * Blocky402 feePayer required for partial-transaction signing.
 *
 * Usage:
 *   ENDPOINT=http://localhost:4021 bun run scripts/x402-hedera-ping-smoke.mts
 */

import { decodePaymentRequiredHeader } from "@x402/core/http";

const ENDPOINT = (process.env.ENDPOINT ?? "http://localhost:4021").replace(/\/$/, "");
const URL = `${ENDPOINT}/api/v1/hedera-commerce/ping-paid`;
const FACILITATOR = (process.env.HEDERA_X402_FACILITATOR_URL ?? "https://api.testnet.blocky402.com").replace(/\/$/, "");

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const supportedRes = await fetch(`${FACILITATOR}/supported`);
if (!supportedRes.ok) fail(`facilitator /supported returned ${supportedRes.status}`);
const supported = await supportedRes.json() as {
  kinds?: Array<{ x402Version?: number; scheme?: string; network?: string; extra?: Record<string, unknown> }>;
};
const kind = supported.kinds?.find((k) =>
  k.x402Version === 2 && k.scheme === "exact" && k.network === "hedera:testnet"
);
if (!kind) fail("facilitator does not advertise x402 v2 exact hedera:testnet");
console.log(`[ok] facilitator supports exact hedera:testnet (feePayer=${String(kind.extra?.feePayer ?? "missing")})`);

const unpaid = await fetch(URL);
if (unpaid.status !== 402) fail(`${URL} returned ${unpaid.status}, expected 402`);
const header = unpaid.headers.get("PAYMENT-REQUIRED");
if (!header) fail("402 response missing PAYMENT-REQUIRED header");
const required = decodePaymentRequiredHeader(header);
const accept = required.accepts.find((a) => a.network === "hedera:testnet" && a.scheme === "exact");
if (!accept) fail("PAYMENT-REQUIRED has no exact hedera:testnet accept entry");
if (accept.asset !== "0.0.0") fail(`expected HBAR asset 0.0.0, got ${accept.asset}`);
if (accept.payTo !== process.env.HEDERA_X402_PAYTO && process.env.HEDERA_X402_PAYTO) {
  fail(`payTo mismatch: expected ${process.env.HEDERA_X402_PAYTO}, got ${accept.payTo}`);
}
if (!/^\d+$/.test(accept.amount)) fail(`non-atomic amount in requirements: ${accept.amount}`);
if (typeof accept.extra?.feePayer !== "string") fail("requirements missing extra.feePayer");

console.log("[ok] unpaid ping-paid returns valid x402 v2 HBAR challenge");
console.log(JSON.stringify({
  url: URL,
  network: accept.network,
  asset: accept.asset,
  amountAtomic: accept.amount,
  payTo: accept.payTo,
  feePayer: accept.extra.feePayer,
}, null, 2));
