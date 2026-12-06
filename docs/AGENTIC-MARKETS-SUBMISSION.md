# Agentic Markets submission package

Operational package for the ETHGlobal Agentic Markets submission. It exists so
the final form, video and prize explanations stay consistent with the deployed
proof instead of becoming a last-minute marketing rewrite.

Core narrative:

> **Receipts that confess.** Agents can pay for services without signup — and
> the receipt admits what was estimated, what was actually consumed, and
> whether the operation really completed.

Motivation framing approved by the maintainer:

> If agents are going to act as economic participants, their receipts have to
> be machine-verifiable public evidence, not a green checkmark inside one
> service's dashboard.

Supporting line:

> Paid, completed and consumed are three different facts.

Do not use unproven claims such as “fraud-proof”, “trustless”,
“enterprise-ready”, “production SLA”, or “autonomous profit”.

## Submission positioning

- Track/framing: continuity / ship-a-feature.
- Partner prize: Hedera continuity only.
- Primary Hedera prize fit: continuity “Built on Hedera”.
- Maintainer decision: no external counterparty exists before the deadline, so
  there is no Most Profitable Agent spike.
- Do **not** claim Most Profitable Agent qualification in the current form:
  the canonical payment is builder-owned payer → builder-owned seller. That is
  valid payment proof, but it is not external revenue under the prize rules.

## Short description draft

Receipts that confess: x402 HBAR payments for agent services, with public
usage records separating what was paid, what completed, and what was actually
consumed.

## Long description draft

AgentBadge x402 Hedera is a machine-payment rail for agent services. A Hono
service can expose exact-price endpoints using `@agentbadge/x402-hedera`; an
agent can discover the price from a standard HTTP 402 challenge, sign locally,
pay in HBAR on Hedera testnet, and receive the service in the same HTTP flow.

The reference deployment sells three machine-payable APIs: market-feed,
EaaS evaluation, and an agent-readiness scan report. The scan report is
metered. A free quote estimates rule volume before payment; after settlement,
the public usage record separates paid amount, operation completion, actual
consumption, and discrepancy.

The canonical verified scan paid 0.003 HBAR for 40 estimated rules. The scan
completed, but only 19 rules were actually consumed. Instead of hiding that
mismatch, the receipt reports `over_estimate` with `delta=21`. This is the
core idea: agent commerce needs receipts that confess, not just successful
payment transactions. If agents are going to act as economic participants,
their receipts have to be machine-verifiable public evidence, not a green
checkmark inside one service's dashboard.

This is a continuity submission. AgentBadge already existed as an agent
marketplace/product server. The new hackathon work is the Hedera x402 SDK,
merchant/payer integration, metered endpoints, usage/evidence exposure,
judge quickstart, and live verification hub. The difference is documented in
the README and public pull requests.

## Hedera prize explanation draft

The project uses Hedera as the payment and verification rail:

- native HBAR (`0.0.0`) is the exact x402 payment asset;
- payer and payTo are Hedera testnet accounts;
- the buyer signs locally using Hedera/Hiero SDK keys;
- Blocky402 verifies and settles the x402 payment and subsidizes network fees;
- Hashscan provides public settlement proof;
- the Hedera mirror node is used for independent verifier confirmation and
  reconciliation;
- the SDK includes `createHederaAgentAccount` as an onboarding helper for new
  agent accounts.

The continuity fit is explicit: AgentBadge existed before the hackathon, and
the hackathon added a working Hedera x402 payment/metering rail rather than
rebranding the pre-existing product.

## Tech stack draft

Bun, TypeScript, Hono, x402 v2, Hedera testnet, Hiero SDK, Blocky402
facilitator, Hashscan, Hedera mirror node, Vitest, Fly.io.

## Important links

- Live verification hub: <https://agentbadge.xyz/hackathon/agentic-markets>
- Canonical Hashscan scan settlement:
  <https://hashscan.io/testnet/transaction/0.0.7162784-1796377525-027738784>
- Canonical UsageRecord:
  <https://agentbadge.xyz/api/v1/hedera-commerce/usage/0.0.7162784%401796377525.027738784>
- Quickstart: `examples/hedera-agent-buyer/`
- SDK: `packages/x402-hedera/`
- AI disclosure: `AI-DISCLOSURE.md`
- PRs: #10, #11, #12
- Final tag: `hackathon-agentic-markets-v2` after final freeze


## Spec-driven workflow summary

Development used an EPIC/SLICE workflow. The public distillation of the
implemented specification is:

- SDK core: typed Hedera x402 configuration, payer client, merchant middleware
  and errors in `packages/x402-hedera`.
- Blocky402 server integration: verification and settlement through the
  facilitator, with facilitator fee-payer trust made explicit.
- Three reference SKUs: market-feed, EaaS evaluation and scan-report.
- Evidence adapter: settlement evidence persisted and reconciled/confirmed
  against public Hedera network data.
- Usage metering: scan-report quote price is derived from estimated rule
  volume; post-settlement usage records expose paid/op/actual/discrepancy.
- Public SDK packaging: the SDK source lives in this repository as a workspace
  package and is evaluated directly rather than through an npm release claim.
- Judge quickstart: `examples/hedera-agent-buyer` reproduces discovery and a
  real buyer-paid testnet transaction.
- Submission readiness: browser-playable probe/quote/usage viewer,
  continuity documentation, AI disclosure and video/submission preparation.

Deferred or explicitly out-of-scope items are not claimed as submission
features: Most Profitable Agent qualification, superficial partner integrations,
HCS audit expansion, signed-offer negotiation, npm publishing, or any breaking
`/api/v1` change.

## ETHGlobal form preparation checklist

Before submitting, fill/check:

- [ ] project title: `AgentBadge x402 SDK` (or existing card title)
- [ ] short description from this file
- [ ] long description from this file, edited by maintainer
- [ ] demo URL: live verification hub
- [ ] repository URL: `https://github.com/spreadzp/agentbadge`
- [ ] final tag URL for `hackathon-agentic-markets-v2`
- [ ] video link/file uploaded
- [ ] screenshots/images uploaded
- [ ] tech stack copied accurately
- [ ] AI disclosure summarized honestly
- [ ] Hedera partner-prize answer pasted and reviewed
- [ ] continuity old/new answer pasted and reviewed
- [ ] no private keys, `.env` values, or internal infrastructure secrets visible

Do not click final submit without explicit maintainer approval.

## Video constraints

ETHGlobal constraints to preserve:

- 2–4 minutes;
- at least 720p;
- real human voice;
- no AI voiceover;
- no mobile-phone recording;
- no speed-up;
- intro no more than 20 seconds;
- show the project in action and remove waiting time by editing, not by
  misleadingly accelerating the footage.

## Video shotlist (~3:05)

| Time | Shot | Exact content |
|---|---|---|
| 0:00–0:15 | Problem/pitch | “Agents can pay APIs without signup — but how do they know what they actually bought? If agents are economic participants, receipts have to be machine-verifiable evidence.” |
| 0:15–0:40 | Browser probe | Open live verification hub, click **Run zero-key probe**, show decoded 402 requirements |
| 0:40–1:05 | Free quote | Choose one bundle, then two bundles, show estimated units and price changing |
| 1:05–1:40 | Real buyer payment | Terminal quickstart with funded testnet account; hide private key and `.env` contents |
| 1:40–2:15 | Settlement proof | Open Hashscan transaction; show SUCCESS, payer, payee and amount |
| 2:15–2:45 | Usage confession | Open UsageRecord; explain paid 0.003 HBAR, estimated 40, actual 19, over-estimate delta 21 |
| 2:45–3:00 | SDK reuse | Show `packages/x402-hedera` file tree and a small merchant/payer snippet |
| 3:00–3:10 | Continuity close | “AgentBadge existed before; the hackathon work is the Hedera x402 rail, documented in PRs and the final tag.” |


## Exact voiceover script (~3:05)

Use this as a teleprompter, but speak naturally. Do not read faster to fit the
time; trim pauses and waiting in edit instead.

### 0:00–0:15 — problem and motivation

“Agents can now pay APIs without signup. But a payment confirmation only
proves that money moved. It does not prove what the service actually did. If
agents are going to act as economic participants, receipts have to be
machine-verifiable evidence.”

### 0:15–0:40 — browser zero-key probe

“This is the live verification page. I am not logged in, and I do not need a
wallet for this first check. I click **Run zero-key probe**. The browser calls
the paid endpoint, receives HTTP 402, and decodes the payment requirement.
Here is the exact scheme, Hedera testnet, the native HBAR asset, the amount,
the recipient, and the facilitator fee payer.”

### 0:40–1:05 — free metering quote

“Before payment, the scan endpoint exposes a free metering quote. With one
bundle it estimates forty rules and prices the scan at zero point zero zero
three HBAR. With two bundles it estimates eighty rules and zero point zero
zero five HBAR. The price is a function of expected work before any payment
happens.”

### 1:05–1:40 — real buyer payment

“Now the optional real purchase. This terminal uses a disposable Hedera
testnet account. The private key stays local and is not shown. The buyer
client signs locally, the service verifies and settles through Blocky402, and
the paid service comes back in the same HTTP response together with the
settlement reference.”

### 1:40–2:15 — Hashscan settlement proof

“Here is the canonical settlement on Hashscan. The transaction is successful.
This payer account paid three hundred thousand tinybars — zero point zero
zero three HBAR — to the service account. Anyone can verify this independently;
you do not need to trust my screenshot.”

### 2:15–2:45 — usage receipt confession

“The important part is here. The usage receipt separates the facts. Paid
amount: three hundred thousand tinybars. Operation completed: true. Estimated
units: forty. Actual units: nineteen. Discrepancy: over-estimate, delta
twenty-one. The receipt confesses that the estimate was too high. Paid,
completed, and consumed are not the same fact.”

### 2:45–3:00 — SDK reuse

“This is not only a demo script. The same workspace package contains the
merchant middleware and the payer client. A Hono service can price endpoints,
and an agent can wrap fetch, sign locally, and pay those endpoints with
explicit spend controls.”

### 3:00–3:10 — continuity close

“AgentBadge existed before this hackathon. The new work is the Hedera x402
payment rail, dynamic metering, usage receipts, and the judge verification
path. That delta is documented in the README, the public pull requests, and
the final immutable tag. Thanks.”

## Recording cheat sheet

Prepare these tabs before recording:

1. `https://agentbadge.xyz/hackathon/agentic-markets`
2. canonical Hashscan transaction
3. canonical UsageRecord JSON
4. GitHub SDK directory
5. GitHub quickstart directory

Prepare a clean terminal:

```bash
cd examples/hedera-agent-buyer
bun install
bun run inspect
bun run buy
```

Safety rules:

- never show `.env` contents;
- never paste or reveal the payer private key;
- if using shell history, clear anything sensitive before recording;
- use a fresh terminal profile/window if possible;
- keep the funded testnet account id visible only if comfortable — account ids
  are public, private keys are not.

## Fallback recording plan

If the live scan or testnet is congested, use a previously recorded successful
terminal segment. Say plainly that the segment was pre-recorded because live
testnet latency was edited out. Do not splice silent footage in a way that
pretends a failed live action succeeded.

## Basic export command

Trim/edit first, then export at 720p or 1080p. Example:

```bash
ffmpeg -i input.mov \
  -vf scale=1920:-2 \
  -c:v libx264 -crf 20 -preset medium \
  -c:a aac -b:a 160k \
  agentic-markets-demo.mp4
```

Do not use `-vf setpts=...` or audio tempo filters to speed up the demo.

## Screenshot list for the submission card

Capture after final deploy:

- desktop hero + interactive console;
- zero-key probe success state;
- quote comparison state;
- usage receipt success state;
- mobile rendering sanity screenshot;
- Hashscan transaction success page crop.

## Maintainer decisions already made

- `AI-DISCLOSURE.md` wording approved as written.
- Motivation framing: use the factual machine-verifiable-receipts sentence;
  do not invent a personal biography or traction story.
- Positioning: Hedera continuity only.
- External counterparty: none before the deadline, so no Most Profitable Agent
  spike and no claim of that prize.

Remaining input: who records the human-voice video and when.
