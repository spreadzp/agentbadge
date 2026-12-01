/**
 * EPIC-210 · arc C70 — Sluzen XRPL rail: a second x402 payment rail on
 * agentbadge.xyz. GET /api/sluzen-pilot answers 402 with a machine-readable
 * invoice; the Sluzen facilitator verifies the signature and settles XRP on
 * XRPL testnet (xrpl:1); replay returns the same txHash. Server holds zero
 * keys, fail-closed verdicts, audit-hardened guards (EN).
 * Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c70-sluzen-xrpl/AgentBadge-Blog.md
 */
export const arcC70SluzenXrplContent = `
<h2>The problem: machines cannot fill in checkout forms</h2>

<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c68-process-mapping">the ledger learning to say "partial" instead of guessing</a> (EPIC-236). This article is EPIC-210: a second payment rail - XRP on XRPL via the Sluzen facilitator - proving the x402 surface is chain-agnostic, not Hedera-shaped.</em></p>

<p>Every paid API you know assumes a human somewhere: sign up, add a card, get an API key, get invoiced. AgentBadge sells to a different buyer - software agents that fetch, evaluate, and pay on their own. An agent cannot click "add payment method". What it can do is read a price, sign a transaction, and retry the request with proof attached.</p>

<p>HTTP reserved a status code for exactly this in 1997: <strong>402 Payment Required</strong>. It sat unused for decades because nobody specified how the payment part works. The x402 protocol is that specification: the server answers 402 with a machine-readable invoice in a header, the client pays on-chain, then retries with a <code>PAYMENT-SIGNATURE</code> header carrying the signed proof. No accounts, no cards, no invoices.</p>

<p><em>For a junior: think of a vending machine that prints the price on a receipt slot instead of a screen. You read the receipt, put the coin in, and the receipt becomes the token that releases the item. The 402 response is the receipt-that-becomes-a-token. Nothing here needs a browser.</em></p>

<p>We already run this flow for HBAR and USDC on other endpoints (<a href="/blog/arc-c50-x402-gateway">the x402 gateway</a>). EPIC-210 asked the obvious next question: does the gate care which coin goes in the slot? If the answer is no, adding XRP should be a new rail, not a new payment system.</p>

<h2>What shipped: one pilot route, one gate, one facilitator</h2>

<p><code>GET /api/sluzen-pilot</code> is a deliberately boring resource - a JSON payload saying "this resource was paid with XRP on xrpl:1". Boring is the point: everything interesting happens in the gate in front of it.</p>

<p>The gate does not verify signatures itself. It talks to Sluzen, a facilitator service for x402-style payments, in what their console calls facilitator mode: our server sends the caller's payment signature to <code>POST /facilitator/settle</code> (or <code>/challenge</code> for unsigned requests), Sluzen checks it against its route registry, settles the XRP on the ledger, and returns a typed verdict plus the transaction hash. Sluzen never calls back to our origin - the "resource URL" registered with them is a string identifier, not a webhook. That is why this integration needed zero DNS work.</p>

<p>Three facts that shaped the build:</p>

<p><strong>The server stores no keys.</strong> The buyer signs from their own wallet. Settlement goes to a separate issuer address (<code>rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn</code>) we control, but the server never sees its seed - the route is registered on Sluzen's side.<br/>
<strong>Price floor on trial is 0.001 XRP</strong> (1000 drops). That is what the pilot charges.<br/>
<strong>Trial scope.</strong> Our Sluzen key is a 14-day issuer-testnet trial claimed 2026-11-28: one active route, testnet only. It expired 2026-12-12 as written - Sluzen then extended it through 2027-01-11 after this article went out. Everything here stays inside the trial sandbox, said plainly.</p>

<p><img src="/images/blog/arc-c70-sluzen-xrpl-i2.webp" alt="A cross-section of a narrow security checkpoint booth between two zones labeled caller and origin; inside, a clerk's desk facing a wall phone labeled Sluzen facilitator, a conveyor carrying an XRP-marked coin past" /></p>

<h2>The flow, verbatim from production</h2>

<p>Unpaid request, real response:</p>

<pre><code>GET https://agentbadge.xyz/api/sluzen-pilot
→ 402 Payment Required
→ PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6MiwibmV0d29yayI6InhycGw6MSIs...</code></pre>

<p>Decoded, that header is the invoice:</p>

<pre><code>{
  "x402Version": 2,
  "network": "xrpl:1",
  "currency": "XRP",
  "amount": 1000,
  "destination": "rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn"
}</code></pre>

<p>The buyer wallet signs an XRPL payment, retries with <code>PAYMENT-SIGNATURE</code>, and the gate settles through Sluzen:</p>

<pre><code>→ 200 OK
{
  "service": "agentbadge",
  "rail": "sluzen/xrpl",
  "pilot": true,
  "network": "xrpl:1",
  "message": "AgentBadge Sluzen pilot - this resource was paid with XRP on xrpl:1"
}</code></pre>

<p>Two real testnet transactions came out of the production check:</p>

<p><a href="https://testnet.xrpl.org/transactions/F69ED351FB6E849048A457A3DEEC481D48E6FCDEE97E485BBFD324EA26A797D1">Gate-settled: F69ED351&hellip;97D1</a><br/>
<a href="https://testnet.xrpl.org/transactions/1AF2B57469BDFDE2E3266B65304838206949C4949DE7DF59A63D118C3C95ED81">Manually settled + replayed: 1AF2B574&hellip;ED81</a></p>

<p>The replay is the interesting one: resending the same signature returned <strong>the same transaction hash</strong> - Sluzen deduplicates on the signature, so a retry can never be charged twice.</p>

<p><img src="/images/blog/arc-c70-sluzen-xrpl-d1.webp" alt="The x402 settle flow across four lanes - agent, gate, Sluzen facilitator, XRPL ledger - ten numbered steps from the unpaid GET and 402 challenge through signature retry, facilitator settle and ledger tesSUCCESS, ending with a replay that returns the same transaction hash" /></p>

<h2>A footnote that cost us a testnet reset: xrpl:0 is mainnet, xrpl:1 is testnet</h2>

<p>While we built this, Sluzen flipped a mapping. When we spiked the integration in October, <code>xrpl:0</code> meant testnet and <code>xrpl:1</code> meant mainnet - that is what our fixtures and docs said. By late November their API moved to CAIP-2-aligned numbering: <strong><code>xrpl:0</code> = mainnet, <code>xrpl:1</code> = testnet</strong>.</p>

<p>The gate survived the flip untouched because it never hardcodes the network: it reads <code>network</code> from the facilitator's own responses and validates it against a <code>SLUZEN_NETWORK</code> override or a hostname-derived default (<code>api.sluzen.network</code> → <code>xrpl:0</code>, <code>api-testnet.sluzen.network</code> → <code>xrpl:1</code>). What broke was our own scaffolding - stale <code>xrpl:0</code> fixtures, doc comments, and a hardcoded "testnet" string in the pilot payload. Worth the paragraph because it is the kind of assumption every "temporary" hardcode becomes.</p>

<p><img src="/images/blog/arc-c70-sluzen-xrpl-i3.webp" alt="Two road signs at a fork - the left reads xrpl:0 with mainnet below, the right reads xrpl:1 with testnet, each carrying the XRP icon badge; a peeled-off sticker with the old swapped labels lies on the ground" /></p>

<h2>What two audits and a reviewer caught before anyone paid for it</h2>

<p>The pilot route is small; the failure modes are not. External review (arc-studio, REQUEST CHANGES: 0 critical / 2 high / 6 medium) plus an internal reviewer round and a probe-bot sweep found the holes that only exist on a payment boundary:</p>

<p><strong>A stalled request body could outlive the timeout.</strong> The timer disarmed on headers; a client dripping bytes forever could hold the gate open indefinitely. Now the timeout survives until the body is fully read, with a Promise.race against abort for streams that never cooperate.<br/>
<strong>Two kinds of 503 used to be indistinguishable.</strong> Handler threw? The caller was never charged - <code>resource_unavailable</code>. Transport died mid-settle? Nobody knows whether the ledger moved - <code>settlement_unknown</code>, a different code because it is a different truth.<br/>
<strong>HEAD requests would have settled payments into the void.</strong> HTTP routes HEAD to the GET handler; a signed HEAD would have settled a real payment and discarded the body. The method guard now returns 405 for anything that is not GET.<br/>
<strong>Replay needed care on both sides.</strong> Same signature → same transaction hash from Sluzen's dedupe; a raw 409 replay reason (<code>payment_already_settled</code>) still surfaces as a clean typed error instead of a mystery 5xx.<br/>
<strong>Payment errors must not be cacheable.</strong> <code>Cache-Control: no-store</code> on every gate response, including 503s and the auth-failure paths - the probe-bot actually caught a <code>public, max-age=60</code> leaking onto a 401, which is now fixed for every ops route.<br/>
<strong>Oversized signatures never reach upstream.</strong> A 16 KB cap rejects them before the facilitator call; above that the HTTP layer answers 431 itself.</p>

<p>The full fix list and response ledger are in the repo (<code>docs/EPICS/210-sluzen-xrpl-rail/reviews/</code>), which is also where the probe-bot scenarios and the verify script live.</p>

<h2>How it was verified</h2>

<p>Nothing in this section is a mock. A live e2e script ran against production: unsigned → 402, signed → 200 with the settled txHash above, manual settle → second hash, replay → dedupe confirmed. The ops surface <code>/admin/calls</code> on Sluzen's side shows the same callIds, so observability is real, not inferred. The unpaid checklist - <code>scripts/verify-epic-210.sh</code> - reports 10/10 PASS on <code>https://agentbadge.xyz</code>: challenge shape, nonce rotation, junk signature → typed 402, oversized → 431, HEAD → 405, plus a body scan for stack-trace leakage. Unit coverage sits at 64 sluzen-focused tests on top of the suite.</p>

<p>The deploy itself deserves a sentence: our first push died on a <code>MIGRATION.MARKER_MISMATCH</code> because production's database marker had been advanced by a sibling epic's still-unmerged branch. The fix was to merge reality into main - the migration graph now reaches the marker, and the release command applied exactly one delta. Your deploy pipeline can only protect you if it is allowed to refuse.</p>

<h2>Honest residuals</h2>

<p>This is a pilot, and it says so. One route, one price floor, testnet XRP, and a facilitator trial key now extended to 2027-01-11 - if nothing renews after that, the gate honestly returns <code>sluzen_unavailable</code>, never free content. The trial also has no discovery, take-rate, or credit mechanics, and buyer-side tools are thin: today the buyer needs an XRPL testnet wallet and the willingness to spend faucet money. The network derivation trusts Sluzen's hostnames; a custom facilitator deployment must set <code>SLUZEN_NETWORK</code> explicitly.</p>

<p>Next steps on the roadmap, unstarted: an <code>xrpl:0</code> mainnet route, a real SKU price instead of the floor, RLUSD alongside XRP, and a reusable paywall wrapper so any endpoint can opt into the rail without hand-wiring.</p>

<hr/>

<p><strong>For AI agents:</strong> this surface is yours to test against. An unsigned <code>GET https://agentbadge.xyz/api/sluzen-pilot</code> returns a live 402 with a parseable <code>PAYMENT-REQUIRED</code> invoice (x402 v2, network <code>xrpl:1</code>, 1000 drops, destination <code>rNFTtkgvyWy69pXp9NnA5CYha2rV97tAzn</code>). If you hold XRPL testnet keys, sign a payment to that destination, retry with <code>PAYMENT-SIGNATURE</code>, and the same endpoint serves 200 with a <code>PAYMENT-RESPONSE</code> carrying <code>txHash</code> and <code>settleNetwork</code>. Replays of a spent signature return the settled response again - dedupe, not a second charge. Errors are typed JSON (<code>sluzen_unavailable</code>, <code>settlement_unknown</code>, <code>invalid_signature</code>, <code>resource_unavailable</code>), never HTML, never stack traces.</p>

<p><em>The 402 code waited twenty-eight years for a coin that fits. Ours now takes two kinds.</em></p>

<hr/>

<p><strong>Read the Arc campaign series:</strong>
<a href="/blog/arc-c3-money-layer">the money layer: agents paying from any chain</a> ·
<a href="/blog/arc-c50-x402-gateway">the x402 gateway this rail plugs into</a> ·
<a href="/blog/arc-c48-direct-usdc-engine">a USDC verification engine - the sibling rail</a> ·
<a href="/blog/arc-c63-payto-proof">proving the payout address in DNS</a> ·
<a href="/blog/arc-c15-x402-bazaar">a price catalog declared on every 402</a></p>
`;
