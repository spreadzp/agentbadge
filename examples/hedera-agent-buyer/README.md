# hedera-agent-buyer — judge quickstart

Buy a real x402-paid service on **Hedera testnet** in ~5 minutes.
No server to run, no database, no signup, no API key — the service
is already live. You play the role of the autonomous buyer agent.

## What this demonstrates

If you do not want to install anything yet, open the live browser verification
hub first: <https://agentbadge.xyz/hackathon/agentic-markets>. It can decode the
same 402 challenge and free metering quote without keys.

- **x402 payment protocol** on Hedera: the service answers `402 Payment
  Required` with machine-readable exact HBAR price; your client signs a
  Hedera transfer locally and retries; settlement is verified by the
  Blocky402 facilitator and the service is delivered in the same HTTP
  response.
- **`@agentbadge/x402-hedera` SDK** (`../../packages/x402-hedera`):
  the payer side you use here is the same package the reference server
  uses for the merchant side.
- **On-chain evidence**: every purchase settles as a real Hedera
  transaction — you get a Hashscan link you can verify independently.

## Requirements

- [Bun](https://bun.sh) ≥ 1.2 (`curl -fsSL https://bun.sh/install | bash`)
- a free Hedera **testnet** account for the paid step — create one at
  [portal.hedera.com](https://portal.hedera.com) (~2 min, auto-funded
  with testnet HBAR; it has no value, this is a test network)

## Step 1 — clone and install (~1 min)

```bash
git clone https://github.com/spreadzp/agentbadge.git
cd agentbadge/examples/hedera-agent-buyer
bun install
```

## Step 2 — zero-key discovery (~30 sec, no account needed)

```bash
bun run inspect
```

Expected output:

```
[1] unpaid probe — the service answers with a payment challenge
  HTTP 402 Payment Required

[2] decoded PAYMENT-REQUIRED — machine-readable price, no signup, no API key
  scheme:    exact
  network:   hedera:testnet
  asset:     0.0.0 (native HBAR)
  amount:    200000 tinybars = 0.002 HBAR
  payTo:     0.0.5266613
  feePayer:  0.0.7162784 (Blocky402 facilitator subsidizes the tx fee)

[3] service catalog — what else can an agent buy here?
  - hedera:scan-report      POST  (metered: 0.001 + 0.00005 HBAR/rule, cap 0.012)
  - hedera:eaas-evaluate    POST  (0.005 HBAR)
  - hedera:market-feed      GET   (0.002 HBAR)
```

This is what an autonomous agent sees: exact price, network, asset and
recipient — everything needed to decide and pay, with zero human setup.

## Step 3 — become the buyer (~2-3 min)

```bash
cp .env.example .env
# paste your testnet account id + private key into .env
bun run buy
```

Expected output:

```
[2] signing locally and paying via @agentbadge/x402-hedera
status:   200

[3] the paid service, delivered in the same HTTP response
  snapshotHash:  ff35a5c0...
  entries:       29 market entries
  sku:           hedera:market-feed

[4] on-chain settlement evidence — verify it yourself
  transaction: 0.0.7162784@1796330278.617714539
  hashscan:    https://hashscan.io/testnet/transaction/0.0.7162784-1796330278-617714539
```

Open the Hashscan link — that is **your** payment, settled on Hedera
testnet, verifiable by anyone. Total cost: 0.002 testnet HBAR (worthless
test tokens from the free faucet).

## What just happened

1. Your probe got `402` + `PAYMENT-REQUIRED` header with exact price.
2. The SDK wrapped `fetch` with Hedera payment logic: it decoded the
   requirements, checked them against **spend controls** (per-payment
   and session caps — see `src/buy.ts`), built a transfer transaction
   and **signed it locally**. Your key never left this process.
3. The retried request carried the signed payload; the merchant server
   verified and settled it through the Blocky402 facilitator; the
   facilitator submitted it to Hedera (and paid the network fee).
4. The service — a live market feed snapshot — came back in the same
   response, plus `PAYMENT-RESPONSE` with the settlement transaction id.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `payer account cannot cover ... HBAR` | fund the account at [portal.hedera.com](https://portal.hedera.com) — the faucet is automatic on account creation |
| `invalid signature` / key errors | the key must be the hex or DER-encoded ECDSA key from the portal, no quotes/spaces in `.env` |
| probe returns non-402 | the live endpoint may be redeploying — retry in a minute, or point `ENDPOINT` at a local server |
| facilitator timeout | testnet congestion — just retry; spend controls cap your exposure anyway |

## Going further

- Buy the other SKUs:
  `HEDERA_SKU_PATH=/api/v1/hedera-commerce/scan-report bun run buy`
  (POST endpoints need a body — see `src/buy.ts` and the catalog's
  `input_schema` at `/api/v1/services`).
- Read the SDK: `../../packages/x402-hedera/src/` — it is small on
  purpose: config, payer client, merchant middleware factory, errors.
- Merchant side: the reference server sells three SKUs using the same
  package's Hono middleware — see `src/server/wiring/hedera-commerce.ts`
  in the repo root.
