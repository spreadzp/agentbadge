/**
 * Paid demo (~2-3 minutes with a funded testnet account).
 *
 * You are the agent: your process discovers the price from the 402
 * challenge, signs a Hedera transfer locally (key never leaves this
 * process), and receives the paid service plus an on-chain settlement
 * transaction you can verify on Hashscan.
 */

import {
  DEFAULT_HBAR_PER_PAYMENT_CAP_ATOMIC,
  DEFAULT_HBAR_SESSION_CAP_ATOMIC,
  createHederaPayerClient,
  wrapFetchWithHederaPayment,
} from "@agentbadge/x402-hedera";

import {
  SKU_URL,
  decodeHeaderJson,
  findHbarAccept,
  hashscanTransactionUrl,
  printAccept,
  probeUnpaid,
  tinybarsToHbar,
  type PaymentRequirements,
} from "./shared";

function fail(message: string): never {
  console.error(`\nFAIL: ${message}`);
  process.exit(1);
}

const accountId = process.env.X402_PAYER_ACCOUNT_ID;
const privateKey = process.env.X402_PAYER_PRIVATE_KEY;

console.log("=== x402-on-Hedera paid purchase ===\n");
console.log(`endpoint: ${SKU_URL}`);

if (!accountId || !privateKey) {
  console.log(`
No payer credentials found. To run the paid purchase:

  1. create a free testnet account at https://portal.hedera.com
     (auto-funded with testnet HBAR, ~2 minutes)
  2. cp .env.example .env
  3. paste X402_PAYER_ACCOUNT_ID and X402_PAYER_PRIVATE_KEY
  4. bun run buy

Your key never leaves this process: it only signs the transfer locally.
You can inspect exactly what is signed in packages/x402-hedera/src/.
`);
  process.exit(1);
}

console.log(`payer:    ${accountId}\n`);

console.log("[1] unpaid probe — discover the price from the challenge");
const probe = await probeUnpaid(SKU_URL);
if (probe.status !== 402 || !probe.header) {
  fail(`expected 402 before payment, got ${probe.status}`);
}
const required = decodeHeaderJson<PaymentRequirements>(probe.header);
const accept = findHbarAccept(required);
if (!accept) fail("no exact hedera:testnet HBAR entry in payment requirements");
printAccept(accept);

console.log("\n[2] signing locally and paying via @agentbadge/x402-hedera");
console.log("    spend controls active (per-payment and session caps)");
const payer = createHederaPayerClient({
  accountId,
  privateKey,
  network: "hedera:testnet",
  asset: "0.0.0",
  maxAmountPerPaymentAtomic:
    process.env.X402_MAX_PER_PAYMENT_ATOMIC ?? DEFAULT_HBAR_PER_PAYMENT_CAP_ATOMIC,
  maxSessionAmountAtomic:
    process.env.X402_MAX_SESSION_ATOMIC ?? DEFAULT_HBAR_SESSION_CAP_ATOMIC,
});
const paidFetch = wrapFetchWithHederaPayment(fetch, payer);

let paid: Response;
try {
  paid = await paidFetch(SKU_URL);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/insufficient|balance|funds/i.test(message)) {
    fail(
      `payer account cannot cover ${tinybarsToHbar(accept.amount)} HBAR — ` +
        "fund it at https://portal.hedera.com (testnet faucet)",
    );
  }
  fail(`payment flow error: ${message}`);
}
console.log(`status:   ${paid.status}`);
if (paid.status !== 200) {
  fail(`paid request returned ${paid.status}: ${(await paid.text()).slice(0, 300)}`);
}

const responseHeader = paid.headers.get("PAYMENT-RESPONSE");
if (!responseHeader) fail("200 response missing PAYMENT-RESPONSE");
const settlement = decodeHeaderJson<{
  success?: boolean;
  transaction?: string;
  payer?: string;
  network?: string;
  errorReason?: string;
}>(responseHeader);
if (!settlement.success || !settlement.transaction) {
  fail(`settlement unsuccessful: ${settlement.errorReason ?? "unknown"}`);
}

console.log("\n[3] the paid service, delivered in the same HTTP response");
const bodyText = await paid.text();
try {
  const body = JSON.parse(bodyText) as Record<string, unknown>;
  if (body.snapshotHash) console.log(`  snapshotHash:  ${body.snapshotHash}`);
  if (body.takenAt) console.log(`  takenAt:       ${body.takenAt}`);
  if (Array.isArray(body.entries)) console.log(`  entries:       ${body.entries.length} market entries`);
  if (body.verdict) console.log(`  verdict:       ${body.verdict}`);
  if (body.sku) console.log(`  sku:           ${body.sku}`);
  console.log(`  (full body: ${bodyText.length} bytes)`);
} catch {
  console.log(`  body: ${bodyText.slice(0, 200)}`);
}

console.log("\n[4] on-chain settlement evidence — verify it yourself");
console.log(`  payer:       ${settlement.payer ?? accountId}`);
console.log(`  network:     ${settlement.network ?? "hedera:testnet"}`);
console.log(`  transaction: ${settlement.transaction}`);
console.log(`  hashscan:    ${hashscanTransactionUrl(settlement.transaction)}`);

console.log("\nPASS: you just bought a service the way autonomous agents will —");
console.log("no signup, no API key, no invoice. Price discovery, payment and");
console.log("delivery in a single HTTP round trip, settled on Hedera.");
