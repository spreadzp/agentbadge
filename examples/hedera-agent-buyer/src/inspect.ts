/**
 * Zero-key demo (~30 seconds, no account needed).
 *
 * Shows what an autonomous agent sees when it discovers a paid service:
 * the x402 payment challenge with exact Hedera testnet HBAR requirements,
 * plus the public service catalog with machine-readable prices.
 */

import {
  ENDPOINT,
  SKU_URL,
  decodeHeaderJson,
  findHbarAccept,
  printAccept,
  probeUnpaid,
  type PaymentRequirements,
} from "./shared";

console.log("=== x402-on-Hedera service discovery (no keys required) ===\n");
console.log(`endpoint: ${SKU_URL}\n`);

console.log("[1] unpaid probe — the service answers with a payment challenge");
const probe = await probeUnpaid(SKU_URL);
if (probe.status !== 402 || !probe.header) {
  console.error(`unexpected: status ${probe.status} (is the endpoint live?)`);
  process.exit(1);
}
console.log(`  HTTP ${probe.status} Payment Required\n`);

const required = decodeHeaderJson<PaymentRequirements>(probe.header);
const accept = findHbarAccept(required);
if (!accept) {
  console.error("no exact hedera:testnet HBAR entry in payment requirements");
  process.exit(1);
}
console.log("[2] decoded PAYMENT-REQUIRED — machine-readable price, no signup, no API key");
printAccept(accept);

console.log("\n[3] service catalog — what else can an agent buy here?");
const catalogRes = await fetch(`${ENDPOINT}/api/v1/services`);
if (!catalogRes.ok) {
  console.log(`  (catalog unavailable: HTTP ${catalogRes.status} — skipping)`);
} else {
  const catalog = (await catalogRes.json()) as {
    services?: Array<{
      sku_id?: string;
      surface?: string;
      name?: string;
      description?: string;
      price_native?: { amount?: string; currency?: string };
      endpoint?: { method?: string; path?: string };
    }>;
  };
  const hedera = (catalog.services ?? []).filter((e) => e.surface === "hedera");
  if (hedera.length === 0) {
    console.log("  (no hedera surface entries in catalog)");
  } else {
    for (const entry of hedera) {
      const price = entry.price_native?.amount
        ? `${entry.price_native.amount} ${entry.price_native.currency ?? "HBAR"}`
        : "priced per call";
      const endpoint = entry.endpoint ? `${entry.endpoint.method} ${entry.endpoint.path}` : "";
      console.log(`  - ${entry.sku_id}`);
      console.log(`      ${entry.name ?? ""} — ${price}`);
      console.log(`      ${endpoint}`);
    }
    console.log(`\n  full machine-readable catalog: ${ENDPOINT}/api/v1/services`);
  }
}

console.log("\n---");
console.log("Next: become the buyer yourself.");
console.log("  1. create a testnet account at https://portal.hedera.com (~2 min, auto-funded)");
console.log("  2. cp .env.example .env and paste your account id + private key");
console.log("  3. bun run buy   →  you pay real (testnet) HBAR and receive the service,");
console.log("     with a Hashscan-verifiable settlement transaction");
