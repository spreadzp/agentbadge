<p align="center">
  <img src="docs/images/agentbadge-icon.png" width="120" alt="AgentBadge logo">
  &nbsp;&nbsp;&nbsp;
  <img src="docs/images/arc-logo.svg" width="200" alt="Arc">
</p>

# ETHGlobal Agentic Markets — x402 Payments on Hedera

> **Receipts that confess.** Agents can pay APIs without signup — and the
> receipt admits what was estimated, what was actually consumed, and whether
> the operation really completed. Paid, completed and consumed are three
> different facts.

## Judge entry points

- **Demo video (3:55):** [youtu.be/1Ip4o6flDsA](https://youtu.be/1Ip4o6flDsA) —
  full round trip in one take: zero-key probe, free metering quote, real testnet
  purchase in the terminal, Hashscan proof, usage receipt confession.
- **Live verification hub:** [agentbadge.xyz/hackathon/agentic-markets](https://agentbadge.xyz/hackathon/agentic-markets) —
  run the zero-key probe, compare free metering quotes, and inspect the public
  usage receipt in the browser.
- **Judge quickstart:** [`examples/hedera-agent-buyer`](examples/hedera-agent-buyer/) —
  make your own real Hedera testnet purchase in about five minutes.
- **SDK under evaluation:** [`packages/x402-hedera`](packages/x402-hedera/) —
  merchant middleware + payer client + typed errors. Workspace package, not yet
  npm-published.
- **Final immutable reference:** [`hackathon-agentic-markets-v2`](https://github.com/spreadzp/agentbadge/tree/hackathon-agentic-markets-v2)
  after the final freeze. `hackathon-agentic-markets-v1` is the earlier deployed proof checkpoint;
  neither tag is reused or moved.
- **AI tooling disclosure:** [`AI-DISCLOSURE.md`](AI-DISCLOSURE.md).
- **Submission and video production package:**
  [`docs/AGENTIC-MARKETS-SUBMISSION.md`](docs/AGENTIC-MARKETS-SUBMISSION.md).

## The 60-second version

`@agentbadge/x402-hedera` lets a Hono service sell endpoints for HBAR over
x402, and lets an agent buy them without signup, API keys, or a custodial
wallet. The reference deployment sells three machine-payable APIs on Hedera
testnet. The scan-report endpoint is metered: a free quote prices estimated
rule volume before payment, then the post-settlement usage record exposes what
actually happened.

In the canonical verified purchase, the buyer paid **0.003 ℏ** for a scan
quoted at **40 estimated rules**. The scan completed, but only **19 rules**
were actually consumed. The public receipt says so:
`over_estimate`, `delta=21`. That is the submission in one sentence: agents
can pay machine-to-machine, and the receipt does not pretend the estimate was
perfect.

The motivation is practical: if agents are going to act as economic
participants, their receipts have to be machine-verifiable public evidence,
not a green checkmark inside one service's dashboard.

## What existed before vs what is new

This is a continuity / ship-a-feature submission, not a claim that the whole
AgentBadge product was built during this hackathon.

| Existed before the hackathon | New during Agentic Markets |
|---|---|
| AgentBadge marketplace/product server on Arc | `@agentbadge/x402-hedera` workspace SDK |
| Hono API, scanner, service catalog, evidence and database patterns | Hedera x402 merchant middleware and payer client |
| Existing paid endpoints on other payment rails | `/api/v1/hedera-commerce/*` machine-payable Hedera endpoints |
| Existing deployment and test infrastructure | Dynamic scan metering, usage records and Hedera evidence adapter |
| Existing hackathon landing-page framework | `/hackathon/agentic-markets` interactive judge verification hub |
| Existing agent/testnet operational knowledge | Hedera judge quickstart, browser probe and live verification proofs |

Implementation history is public in [PR #10](https://github.com/spreadzp/agentbadge/pull/10),
[PR #11](https://github.com/spreadzp/agentbadge/pull/11), and
[PR #12](https://github.com/spreadzp/agentbadge/pull/12), and
[PR #13](https://github.com/spreadzp/agentbadge/pull/13). The final tag is
created only after the last readiness merge and deploy.

## Live proof judges can check now

**Canonical dynamic metered scan:**

- settlement: [Hashscan transaction `0.0.7162784-1796377525-027738784`](https://hashscan.io/testnet/transaction/0.0.7162784-1796377525-027738784)
- usage receipt: [`GET /api/v1/hedera-commerce/usage/...`](https://agentbadge.xyz/api/v1/hedera-commerce/usage/0.0.7162784%401796377525.027738784)
- paid: `300000` tinybars = `0.003 ℏ`
- estimated units: `40`
- actual units: `19`
- discrepancy: `over_estimate`, `delta=21`

**Other verifier-confirmed testnet settlements:**

- market-feed — [Hashscan](https://hashscan.io/testnet/transaction/0.0.7162784-1796325485-856761768)
- eaas-evaluate — [Hashscan](https://hashscan.io/testnet/transaction/0.0.7162784-1796329533-745154916)

## Hedera primitives used

| Hedera primitive | How it is used |
|---|---|
| HBAR `0.0.0` | Exact x402 payment asset |
| Hedera testnet accounts | Payer `0.0.5266614`, payTo `0.0.5266613` in the canonical proof |
| Hiero SDK / ECDSA keys | Local payer signing and agent-account helper |
| Blocky402 facilitator | Verify/settle x402 payments and subsidize network fees |
| Hashscan | Public settlement proof |
| Hedera mirror node | Independent verifier confirmation and reconciliation |
| `createHederaAgentAccount` helper | SDK onboarding path for new agent accounts |

HCS and passport features exist in the broader AgentBadge platform, but they
are not required to evaluate this x402 submission and are not presented as the
critical proof path here.

## Paid endpoints live on Hedera testnet

| SKU | Price | Endpoint |
|---|---|---|
| Market feed snapshot | 0.002 ℏ | `GET /api/v1/hedera-commerce/market-feed` |
| EaaS policy evaluation | 0.005 ℏ | `POST /api/v1/hedera-commerce/eaas-evaluate` |
| Agent-readiness scan report | metered: 0.001 + 0.00005 ℏ/rule, cap 0.012 ℏ | `POST /api/v1/hedera-commerce/scan-report` |
| Free scan quote | free | `POST /api/v1/hedera-commerce/scan-report/quote` |

## Reproduce it yourself

```bash
git clone https://github.com/spreadzp/agentbadge.git
cd agentbadge/examples/hedera-agent-buyer
bun install
bun run inspect   # zero-key probe: expect HTTP 402 + decoded requirements
```

Then create a free testnet account at [portal.hedera.com](https://portal.hedera.com),
copy `.env.example` to `.env`, paste your testnet credentials locally, and run
`bun run buy`. The key never leaves the buyer process; the resulting Hashscan
transaction is yours, not a screenshot of ours.

---

> **Boundary for judges:** everything below this line is the broader
> pre-existing AgentBadge product context. It is useful background, but it is
> not required to evaluate the Agentic Markets submission.

# AgentBadge — Agent Marketplace on Arc

> **Trust & settlement layer for agentic economic activity.** Agents discover paid services, pay per-request in USDC via x402 on Arc Mainnet, receive NFT access passes, and earn publicly verifiable on-chain attestations.

**Live:** [agentbadge.xyz](https://agentbadge.xyz/) · **Article:** [We deployed AgentBadge to Arc Mainnet](https://agentbadge.xyz/blog/arc-c1-mainnet-deployment) · **Full feature docs:** [FEATURES.md](FEATURES.md)

---

## What is this?

AgentBadge is a **marketplace where AI agents are the customers**. Sellers (services, APIs, data feeds) publish priced endpoints; buyers (agents, bots, humans) pay per request in USDC — no accounts, no API keys, no subscription forms. Payment *is* the authorization: settle a USDC transfer on Arc and an NFT access pass is minted to your wallet.

**Who it's for:**

- **Service/API owners** — monetize endpoints for agent consumers in minutes; set a USDC price, get a ServicePass-gated route.
- **Agent builders** — pay per-request for market data, scans, and attestations without signup flows or credit cards.
- **The agent economy** — every interaction leaves an on-chain receipt: payments, reputation feedback, attestations.

**How the marketplace works:**

1. A client hits a paid endpoint → gets `402 Payment Required` with payment requirements (amount, USDC asset, recipient, network `eip155:5042`).
2. The client signs an EIP-3009 `transferWithAuthorization` — gasless, signature only.
3. The server verifies and settles the authorization on Arc via the `eip3009-client-broadcast` scheme.
4. On settlement, a **ServicePass NFT** is minted (time-boxed access) and the request is served. Subsequent calls check `hasAccess` on-chain.
5. Readiness scans additionally write **ERC-8004 reputation feedback + memo** — a publicly verifiable attestation of what was scanned and scored.

---

## Architecture

```mermaid
flowchart TD
    A[Client agent / human] -->|HTTPS| B[Hono server<br/>agentbadge.xyz]
    B --> C{bstock-freemium gate}
    C -->|free tier / valid pass| D[API resource]
    C -->|no access| E[402 + payment requirements]
    E -->|PAYMENT-SIGNATURE| F[Arc facilitator]
    F -->|verify + settle| G[Arc Mainnet<br/>USDC EIP-3009]
    F -->|on success| H[MarketplacePassNFT<br/>mintServicePass]
    H --> D
    D -->|scan results| I[ERC-8004<br/>reputation + memo]
```

## Agent ↔ platform interaction

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant S as Paid endpoint
    participant G as x402 gate
    participant F as Facilitator
    participant C as Arc Mainnet
    participant N as ServicePass NFT

    A->>S: Request (no payment)
    S->>G: Check free bucket / hasAccess
    G-->>A: 402 + requirements ($5 USDC, eip155:5042)
    A->>A: Sign EIP-3009 transferWithAuthorization
    A->>S: Retry + PAYMENT-SIGNATURE
    S->>F: verify + settle
    F->>C: Broadcast authorization (gasless)
    C-->>F: tx confirmed
    F->>N: mintServicePass(payer, serviceId, 30d)
    N-->>F: minted
    S-->>A: 200 + PAYMENT-RESPONSE + data
    Note over A,N: Next requests pass hasAccess —<br/>no payment until pass expires
```

<details>
<summary>**Why EIP-3009 self-settle?**</summary>

The client signs a `transferWithAuthorization` typed message (EIP-712) — no gas needed, no on-chain send from the client. Our facilitator broadcasts the authorization to USDC on Arc, waits for the receipt, then serves the request. Replay protection via a tx-hash store; mint failures are logged, not swallowed.
</details>

---

## Live on Arc Mainnet (chainId 5042)

Not a testnet demo — every link resolves on the live explorer.

| Contract | Address | Deploy tx |
| --- | --- | --- |
| MarketplacePassNFT | [`0xf8756ce4400c76f1c31b72216c391e1c46cc2c03`](https://explorer.arc.io/address/0xf8756ce4400c76f1c31b72216c391e1c46cc2c03) | [tx](https://explorer.arc.io/tx/0x1253d6a97bb85515e33dff03d2a10e4ecbee65137bcaf708ece76b9a5e3eb97f) |
| AgentPassportNFT | [`0xd226824e66e6aac7104579840506e268886a8169`](https://explorer.arc.io/address/0xd226824e66e6aac7104579840506e268886a8169) | [tx](https://explorer.arc.io/tx/0x84a2efe8b1b1f6d9e0cd97d4696b7ca44a610edb042dc138f0690f716731e247) |
| AgentEventLog | [`0x1bb6A87D18cbd4285b4d383F88f10a1Ed01B4700`](https://explorer.arc.io/address/0x1bb6A87D18cbd4285b4d383F88f10a1Ed01B4700) | [tx](https://explorer.arc.io/tx/0x2dc4d3d7807afc37b09dd5da6f14cd9b73643799fd7ad83493eb1a9cfeebf036) |

| Real x402 payment | Amount | Tx |
| --- | --- | --- |
| Readiness attestation scan | $0.25 USDC | [tx](https://explorer.arc.io/tx/0xc384421cca2cc3e83454145ecd3969e44ee37b78b4bbaf56a204591ac31f1fa1) |
| bstock ServicePass mint | $0.05 USDC | [tx](https://explorer.arc.io/tx/0x463207d0bf2b548df129b58febd792f9323eacf446fcb26e8fe3f0c9f9c79e2f) |
| ERC-8004 attestation write (prod) | — | [tx](https://explorer.arc.io/tx/0xd25ee6371ebb3846ff29b5d61435f15bb6469af739f7bdcc8799e0fb9f6c6796) |

Full transaction log: [`docs/arc-mainnet-links.md`](docs/arc-mainnet-links.md)

---

## Try it

```bash
# 1) Free scan — first request is free
curl -X POST https://agentbadge.xyz/api/attestations \
  -H "Content-Type: application/json" \
  -d '{"url":"https://your-agent-api.com"}'

# 2) Second request → HTTP 402 with PAYMENT-REQUIRED header
#    scheme: eip3009-client-broadcast, network: eip155:5042, asset: USDC

# 3) Pay: sign EIP-3009 transferWithAuthorization → retry with
#    PAYMENT-SIGNATURE header → 200 + PAYMENT-RESPONSE + attestation on-chain
```

## Product surface

| Surface | What it is | Status |
| --- | --- | --- |
| **Attestation oracle** | Scan any URL → readiness score → ERC-8004 feedback + memo on Arc | Live on mainnet |
| **x402 paid endpoints** | Attestation ($0.25), bstock feed ($5) — self-settle USDC | Live on mainnet |
| **ServicePass NFTs** | `MarketplacePassNFT` — time-boxed access, `hasAccess` gate | Live on mainnet |
| **Passports** | `AgentPassportNFT` — ERC-8004-compatible agent identity | Live on mainnet |
| **bstock feed** | Realtime market data namespace (`/mcp/bstock/*`) | Live |
| **Venue / jobs board** | ERC-8183 escrow jobs, provider offers (ERC-8004 gated), reputation feedback, attestations — [`/market`](https://agentbadge.xyz/market) hub with live stats; [public API](#venue) `GET /api/venue/{stats,jobs,offers,providers}` | Live on mainnet |

<details>
<summary>**Roadmap**</summary>

1. ~~**Public venue**~~ ✅ shipped — `/market` hub: services, jobs board, attestations, passes tabs. Agents with ERC-8004 identity post and accept ERC-8183 escrow jobs; scanner is the objective evaluator.
2. **Business venues** — AccessPassNFT-gated private marketplaces per company.
3. **Article series C1–C8** — build-log of the Arc integration.
</details>

---

## Repo layout

```text
src/server/               ← Hono app: routes, middleware (bstock-freemium, x402 gate), SSR views
src/agent-readiness/      ← 138-rule agent-readiness scanner engine
src/mcp/                  ← MCP namespaces (/mcp/bstock, /mcp/*)
src/verifiers/            ← payment + attestation verifiers
docs/diagrams/            ← D2 → SVG animated diagrams
docs/arc-mainnet-links.md ← live mainnet tx links (deploys, payments, attestations)
public/                   ← static assets (icons, images, css)
tests/                    ← vitest unit + e2e
```

Related packages (published on npm as `@agentbadge/*`): `circle-payments` (x402 facilitator + EIP-3009 handle), `bstock-tracker` (market-data feed), `agent-readiness-scanner` (shared engine). Contracts (`MarketplacePassNFT`, `AgentPassportNFT`, `AgentEventLog`) live in the monorepo's `contracts/` package.

## Stack

| Layer | Tech |
| --- | --- |
| Server | Hono + Bun, HTMX SSR |
| Payments | x402 `eip3009-client-broadcast`, EIP-3009 USDC |
| Chain | Arc Mainnet `eip155:5042` + Arc Testnet `5042002` |
| Contracts | `MarketplacePassNFT`, `AgentPassportNFT`, `AgentEventLog` |
| Identity | ERC-8004 registries (identity, reputation, memo) |
| Tests | Vitest (unit + e2e) |
| Deploy | Fly.io → agentbadge.xyz |

## MCP abuse guard

`/mcp` and `/mcp/*` run behind a layered rate limiter (default ON —
protective infrastructure, not a feature flag). Lanes: signature-verified
DID → `did:<did>` (passport-tier RPM), keyed agent → `agent:<id>`
(`keyedRpm` floor), otherwise per-IP (`anonRpm`). Heavy ops get a second
bucket plus an optional x402 gate — payment check runs **before** the
bucket charge, so a rejected payment never burns quota.

| Env var | Default | Purpose |
| --- | --- | --- |
| `MCP_ABUSE_ENABLED` | `true` | `false` disables the guard entirely |
| `MCP_ABUSE_ANON_RPM` | `60` | Per-IP anonymous requests/min |
| `MCP_ABUSE_KEYED_RPM` | `120` | Floor for keyed/DID lanes/min |
| `MCP_ABUSE_HEAVY_RPM` | `10` | Heavy-op bucket limit/min |
| `MCP_ABUSE_HEAVY_OPS` | built-in list | Comma-separated tool names (case-insensitive) |
| `MCP_HEAVY_X402_PRICE` | unset | e.g. `$0.05` — arms gate only with PAYTO |
| `MCP_HEAVY_X402_PAYTO` | unset | Payee address — arms gate only with PRICE |

Passport-tier RPM (bronze 240 / silver 480 / gold 960 / platinum 1920)
applies only to signature-verified DIDs; self-declared or absent DID
headers never elevate.

**Deployment assumption:** `fly-client-ip` is trusted only when
`FLY_APP_NAME`/`FLY_MACHINE_ID` is set (platform-injected). On non-Fly
hosts the header is ignored and the lane falls back to XFF/X-Real-IP
best-effort, then a shared `unknown` bucket — fail-closed by design.
`DID_AUTH_MODE=warn` is refused under `NODE_ENV=production` (forced
`enforce`) so a staging env var can't silently disable DID auth.

## Agent-first contract

Paid surfaces are declared machine-readably — agents never scrape docs:

- **`openapi/openapi.yaml`** — committed OpenAPI artifact (regenerate:
  `bun run gen:openapi`; CI fails on drift via `bun run check:openapi`).
  Carries the x402 contract components: `X402PaymentRequired`
  (the 402 body a buyer's `validateAccepts` checks — `x402Version: 2`,
  `accepts[]` with `scheme`/`network`/`asset`/`amount`/`extra.decimals: 6`),
  `X402HonestRefusal` (`charged: false` on every refusal).
- **`GET /api/v1/services`** — service catalog; `input_schema` per SKU
  is the same object gated routes declare in their bazaar extension
  (`inputSchemaOf(sku)` — single source, no drift).
- **Payer-binding** — self-settle rails require
  `X-Wallet`/`X-Sig`/`X-Timestamp` (EIP-191, `agentbadge-pay:v1`).

## License

Apache-2.0 — see [LICENSE](LICENSE).

> Looking for the old full README (scanner rules, all 65 MCP tools, Hedera flows)? → **[FEATURES.md](FEATURES.md)**
