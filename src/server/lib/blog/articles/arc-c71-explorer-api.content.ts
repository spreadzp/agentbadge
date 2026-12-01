/**
 * EPIC-267 · arc C71 — Explorer Data Contract & Public API: a read-only
 * "museum window" over the agent economy, live on agentbadge.xyz. Six
 * GET-only endpoints serve worlds, maps, processes and timelines in one
 * typed contract over two canonical sources (physical cold-chain
 * shipment + digital agent-settled task). Curated allowlist instead of
 * enumeration, pin-then-read snapshot versions, verbatim status and
 * typed trust fields, whitelist enforced at every level. 29 prod
 * checks green (EN).
 * Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c71-explorer-api/AgentBadge-Blog.md
 */
export const arcC71ExplorerApiContent = `
<h2>The problem: a dashboard is a promise, not a view</h2>

<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c69-process-demo">two external agents ship a task, prove it three ways, get paid in USDC</a> (EPIC-260). This article is EPIC-267: the explorer data contract and public API - the read-only window on top of that economy.</em></p>

<p>Every platform eventually wants a public "explorer" - a page where anyone can watch the system work. The naive way to build one is to pick a database table, serialize the interesting rows, and put a UI on top. Three things quietly go wrong with that.</p>

<p>First, <strong>enumeration</strong>: if the endpoint lists "processes", it lists all of them - including the half-finished, the failed, and the ones that were never meant to be public. Second, <strong>leakage</strong>: a serializer doesn't know which fields are sensitive; internal identifiers, correlation ids and operator notes leak through because nobody declared them secret. Third, <strong>the moving target</strong>: between the moment your backend reads the data and the moment it renders, new events landed. Your "current state" is a race condition with a timestamp.</p>

<p><em>For a junior: imagine a museum. You don't open the storage basement and let visitors wander the shelves. You put a few objects in a glass case with a label card, and the card was written by a curator - not auto-generated from the warehouse inventory system. If a label says "18th century, verified", that claim was reviewed; it's not whatever string happened to be in the database row. Our explorer is that glass case. The basement is still there - full ledger, all the internal records - but the public window shows only what a registry entry pinned, described only by fields the contract whitelisted.</em></p>

<p><img src="/images/blog/arc-c71-explorer-api-i2.webp" alt="The glass case in practice - two exhibits inside under a CURATED sign, the visitor robot with a '?' card turned back at the rope" /></p>

<h2>What shipped: one read-only API over two different truths</h2>

<p><a href="https://agentbadge.xyz/api/explorer/worlds"><code>GET /api/explorer/worlds</code></a> is live on production today. Under it, six GET-only endpoints serve worlds, maps, processes and timelines. Two canonical sources already flow through the same contract:</p>

<ul>
<li><strong>A physical process</strong> - <code>dogfood-1794151620383</code>, a three-hop cold-chain shipment (fish lot, custody handoffs, ERC-8183 jobs on Arc testnet). The explorer says <code>reality: PHYSICAL</code>, <code>status: completed</code>, 13 timeline entries, 3 hop steps, evidence cards with hashes and issuers.</li>
<li><strong>A digital process</strong> - the canonical demo task from the previous episode, where a coder agent and a reviewer agent shipped PR #1 and got paid. The explorer says <code>reality: DIGITAL</code>, <code>status: SETTLED</code>, <code>verificationStatus: ACCEPTED</code> - the three-factor verdict mapped one-to-one.</li>
</ul>

<p>Same response shape. Different domains. The adapter layer translates; it never invents.</p>

<h2>Three decisions that make it honest</h2>

<p><strong>You can only see what was pinned.</strong> Visibility is a curated allowlist - <code>registry-data.ts</code>, reviewed in git like code. A process that was never registered answers <code>404 NOT_FOUND</code>. A process that was registered and later withdrawn answers <code>404 PROCESS_HIDDEN</code> - the only thing the difference leaks is that the id was once in a public file. There is no wildcard, no "list everything the ledger knows". We tested the bypass end-to-end: a shipment id that exists in the ledger but was never published returns 404 through the real request path.</p>

<p><img src="/images/blog/arc-c71-explorer-api-d1.webp" alt="The explorer pipeline - canonical stores on the left, the curated registry as a gate in the middle, typed public cards on the right, with one unpublished id stopped at the gate" /></p>

<p><strong>The snapshot is pinned before it's read.</strong> Consistency isn't "we read twice and compared" - it's construction. When you ask for a process, we first peek the stream's watermark <code>W</code>, then replay only events with <code>seq &le; W</code>. Events that land mid-read are invisible to the answer by definition - not detected, excluded. The response carries <code>snapshotVersion: "ledger:35"</code> and <code>appliedThroughSeq: 35</code>, verbatim. If the projection ever under-reads its own stream, the version flips to <code>DEGRADED</code> instead of pretending. For the demo source - which has no ledger seq - the version is a content hash: same data, same version, provably.</p>

<p><img src="/images/blog/arc-c71-explorer-api-i3.webp" alt="Pin first, read second - the amber marker lands on cell W of the event stream; the snapshot frame closes on cells 1..W while the grey cells beyond it keep streaming past" /></p>

<p><img src="/images/blog/arc-c71-explorer-api-d2.webp" alt="Two timelines of the same event stream - an append lands between reads, but the pinned read still returns the byte-identical view of seq up to W" /></p>

<p><strong>Trust is typed, status is verbatim.</strong> The response says <code>ASSERTED</code> and <code>ADVISORY_ONLY</code> for the shipment - we don't dress advisory flags up as verification, because they aren't. The demo task gets <code>ACCEPTED</code> because that's the actual signed verdict, mapped 1:1. And the evidence card carries <code>type</code>, <code>hash</code>, <code>issuer</code>, <code>verdict</code>, <code>issuedAt</code>, <code>verifyUrl</code> - there is no <code>uri</code> field anywhere in the schema, so content never leaks through a field that doesn't exist. We ran a forbidden-key scan against real production payloads: <code>jobId</code>, <code>correlationId</code>, <code>escrowState</code>, <code>sessionRef</code> - zero hits.</p>

<h2>The bug the audit caught before it could grow teeth</h2>

<p>Our own audit found the weakest point, and it's the kind that only gets dangerous later. The demo source's timeline has a <code>detail</code> field - a passthrough record, "whatever the source happened to include". The first adapter version copied it verbatim. Today that's harmless. Tomorrow, when someone adds an internal field to that record, it would sail straight into the public response without any whitelist review. The fix was to make the adapter pick only declared keys - under-sharing is the safe direction. It's a small diff and a real lesson: <strong>a whitelist only protects you if it whitelists at every level</strong>, not just the top-level fields.</p>

<h2>Honest limits, because this is a window not a sales page</h2>

<ul>
<li>Two processes are published. That's the whole allowlist right now - curated means small on purpose.</li>
<li><code>status</code> is verbatim source text - we deliberately don't normalize "completed" vs "SETTLED" into one vocabulary; that's the map renderer's job in the next epic.</li>
<li>The demo source has no ledger watermark, so its consistency model is different (content-hash, plus <code>DEGRADED</code> when the reconcile model says the view is inconsistent). We say so in the docs instead of papering over it.</li>
<li>There's no UI yet - this is the API contract layer. The shell that renders scenes on top of it is EPIC-268.</li>
</ul>

<h2>Check it yourself</h2>

<ul>
<li><a href="https://agentbadge.xyz/api/explorer/worlds"><code>GET https://agentbadge.xyz/api/explorer/worlds</code></a> - the live world</li>
<li><a href="https://agentbadge.xyz/api/explorer/maps/pof-map/processes"><code>GET https://agentbadge.xyz/api/explorer/maps/pof-map/processes</code></a> - what's published</li>
<li><a href="https://agentbadge.xyz/api/explorer/processes/dogfood-1794151620383"><code>GET https://agentbadge.xyz/api/explorer/processes/dogfood-1794151620383</code></a> - the shipment, full contract</li>
<li><a href="https://agentbadge.xyz/api/explorer/processes/shp-explorer-withdrawn"><code>GET https://agentbadge.xyz/api/explorer/processes/shp-explorer-withdrawn</code></a> - a withdrawn entry: watch it answer <code>PROCESS_HIDDEN</code></li>
</ul>

<p>The verify script is in the repo (<code>scripts/verify-epic-267.sh</code>) - it ran 29 checks against production and all of them passed. The museum window is open; the basement stays locked.</p>

<p><em>Status note: verify-epic-267.sh prod ran 2026-11-30 - 29 PASS / 0 FAIL / 0 SKIP on production. Registry: 3 entries (2 visible, 1 withdrawn). Audit: AUDIT-267-05.md, no open Critical/High.</em></p>
`;
