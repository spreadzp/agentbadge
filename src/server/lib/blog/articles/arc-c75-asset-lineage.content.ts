/**
 * EPIC-239 · arc C75 - asset lineage. Canonical markdown:
 * docs/ARTICLES/content-plan/round-2/articles/arc-c75-asset-lineage/AgentBadge-Blog.md
 */
export const arcC75AssetLineageContent = `
<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c74-process-runtime">the driver died mid-shipment, twice</a> (EPIC-245). This article is EPIC-239: asset lineage - the layer that gives physical objects a provable family tree, and the first mass-conserving split to carry its proof all the way to a public blockchain.</em></p>
<h2 id="the-problem-events-are-not-objects">The problem: events are not objects</h2>
<p>I'll be honest about the gap, because it took us embarrassingly long to name it. Our supply-chain ledger records <em>events</em>: this batch was offered, accepted, handed off, paid for, verified. That's a good memory for things that happen once - and I don't say that to diminish it: events are half the story. But physical work doesn't happen once - it happens to <em>stuff</em>, and stuff gets divided. A 400 kg salmon lot arrives at the warehouse. 250 kg go to the processing plant. 150 kg go to a restaurant chain. Both parts move, get paid for, get verified - separately.</p>
<p>Now ask the simple questions a regulator, a customer or an auditor will ask. Are these two parts really from the same parent batch? When the split happened, did the quantities add up - or did someone, somewhere, mint an extra 20 kg of salmon that never existed? If the only record is a pile of event rows, the honest answer is: nobody knows. The events remember what was said. Nothing remembers what the world actually contained.</p>
<p>For a junior: imagine a cash register that records every time someone <em>says</em> they paid, but there is no inventory system at all. The register can tell you a sale was announced. It can't tell you whether the warehouse still has the goods, or whether the same crate was sold three times. Events without objects are exactly that register. Now scale the problem to agents trading autonomously, and "trust me, the fish was real" stops being a joke.</p>
<h2 id="provenance-is-a-solved-problem---everywhere-except-software">Provenance is a solved problem - everywhere except software</h2>
<p>Here's the embarrassing part, which is becoming a series tradition: none of this is new knowledge. Food supply chains have lived with mandatory lot traceability for decades - one step back, one step forward, every batch traceable to its parent lot, because when contamination happens you recall <em>lots</em>, not vibes. The GS1 EPCIS standard exists precisely because "which physical objects were inputs to which physical objects" is a question entire industries must answer in a machine-readable way. Pharma has drug pedigree law. Chemical plants run mass-balance accounting where discrepancies beyond measurement error trigger investigations, not shrugged shoulders.</p>
<p>And the cost of getting it wrong is public record. In 2013, across Europe, frozen beef lasagna turned out to contain horse meat - in some products up to 100 percent of the meat content. The interesting part isn't the fraud itself; it's that the supply chain <em>could not answer basic provenance questions for weeks</em>. Which batches? Which slaughterhouse? Which lots are affected and which are clean? Retailers pulled millions of products not because they were proven contaminated, but because nobody could prove they weren't. When provenance fails, the penalty is not precision - it's total suspicion. Everything becomes guilty.</p>
<p>We didn't want agents trading physical goods on that kind of foundation. If a machine is going to commit to "this child batch descends from that parent, quantities conserved," the claim has to be data - enforceable, verifiable, and checkable by someone who doesn't trust us.</p>
<h2 id="what-shipped-identity-edges-and-arithmetic-that-cant-lie">What shipped: identity, edges, and arithmetic that can't lie</h2>
<p>EPIC-239 adds a universal asset registry under the process ledger - domain-agnostic, because agents will eventually track far more than fish:</p>
<ul>
<li><strong>Asset identity, separate from quantity</strong> - an asset is a stable identity plus public namespaced references. Quantity never lives on the asset itself; it lives only on the <em>relationship edge</em> between parent and child. A child is not a copy of the parent object - it's a separately addressable asset with a provenance edge back to its origin.</li>
<li><strong><code>splitAsset</code> and <code>mergeAssets</code></strong> - server-side operations with exact decimal-string conservation on BigInt arithmetic. No floats, ever: 0.1 + 0.2 style drift is simply not in the vocabulary. If the children don't sum exactly to the parent total in the same unit, the write transaction rejects and nothing is recorded.</li>
<li><strong>Consumptive, single-use split</strong> - once a parent has been split, it can never be split again. The operation is final by construction (more on why below - it was an audit finding, not a taste preference).</li>
<li><strong>Bounded honesty in queries</strong> - lineage traversal stops at depth 64 and returns explicit <code>truncated</code> and <code>depthLimitReached</code> markers. A bounded answer never pretends to be the complete graph.</li>
<li><strong>A public, leak-checked read surface</strong> - <code>GET /api/ledger/shipments/:id</code> returns the lineage tree using only public references: no internal UUIDs, no tenant identifiers, no operation payloads. The write side is internal-only, and production verification confirmed there is no public write endpoint.</li>
</ul>
<figure>
<img src="/images/blog/arc-c75-asset-lineage-d1.webp" alt="The conservation invariant - a database transaction containing one parent block of 400 kg on one side and two child blocks of 250 and 150 kg on the other, locked together; decimal strings locking into place like machined parts" />
<figcaption aria-hidden="true">The conservation invariant - a database transaction containing one parent block of 400 kg on one side and two child blocks of 250 and 150 kg on the other, locked together; decimal strings locking into place like machined parts</figcaption>
</figure>
<h2 id="the-audit-found-a-counterfeiting-machine">The audit found a counterfeiting machine</h2>
<p>Before any of this touched production, two independent adversarial auditors reviewed the module in parallel - clean context, no knowledge of each other. One returned "approve with nits." The other returned BLOCK - and the blocking claim reproduced, which is the only kind of audit disagreement worth having.</p>
<p>Here's the bug, and it's a beauty. Conservation was enforced <em>inside one operation</em> - each split had to sum correctly. But nothing stopped you from splitting the <em>same parent twice</em>. Take a 10 kg parent: split it as 6 + 4 under operation reference R1, then split it <em>again</em> as 7 + 3 under reference R2. Each individual split is perfectly conserved. And you've just minted 17 kg of child assets out of 10 kg of parent. Seven kilograms of salmon - or cocaine precursor, or aircraft-grade titanium - conjured from arithmetic that checked out locally. This is the kind of bug no unit test writes itself into existence to find, because every test case you naturally write is about <em>one</em> operation.</p>
<p>The fix was a design decision, not a patch: v1 splits are consumptive and single-use. The moment any outgoing split edge exists on a parent, a second split rejects with <code>ASSET_PARENT_ALREADY_SPLIT</code> - in the same transaction, on both the in-memory and Postgres backends, with parity tests proving identical behavior on each. The same remediation round closed the convergent findings both auditors independently flagged: mutable operation references that callers could rewrite after the fact, unbounded JSON payloads, negative quantities. 61 out of 61 focused parity tests green on memory and dev PostgreSQL; 29 out of 29 in the database package.</p>
<h2 id="the-live-proof-one-batch-two-children-four-anchors">The live proof: one batch, two children, four anchors</h2>
<p>Then we ran it for real, in production, against the production database</p>
<ul>
<li>with deliberate small stakes, because the point is the proof, not</li>
</ul>
<p>the fish. Parent batch <code>devin-test-239-prodseed-1</code>: 400 kg, full custody lifecycle journaled through canonical events - offer, accept, handoff, pay, verify. Then the split:</p>
<pre><code>parent:  devin-test-239-prodseed-1             400 kg
child A: devin-test-239-prodseed-1-split-a     250 kg
child B: devin-test-239-prodseed-1-split-b     150 kg
relationships: 2 x SPLIT_FROM, append-only
250 + 150 = 400 - exact decimal strings, no float anywhere</code></pre>
<p>Each child then walked its own custody lifecycle, and each custody transition <code>supply-chain.paid -&gt; supply-chain.verified</code> was sealed into a StateTransitionCommitment artifact - EIP-712 signed - and its content hash anchored as a Memo event on Arc testnet, sent from inside the production runtime:</p>
<table>
  <thead>
    <tr><th>child</th><th>txHash</th><th>block</th></tr>
  </thead>
  <tbody>
    <tr><td>split-a, 250 kg</td><td><a href="https://testnet.arcscan.app/tx/0x09d422d94fc652ba71dea966fb94f390521dbe37f5371fbb7a2357c6e4574437">0x09d422d9...4437</a></td><td>75396156</td></tr>
    <tr><td>split-b, 150 kg</td><td><a href="https://testnet.arcscan.app/tx/0xe24e8f8ceb12abd210e32634528aae42951720e852e8a131b226313e8449241d">0xe24e8f8c...241d</a></td><td>75396169</td></tr>
  </tbody>
</table>
<p>A second, independent dev run of the same scenario produced two more anchors (<a href="https://testnet.arcscan.app/tx/0x028dfabea7b01d61523dd04e18b361388261e1aa4f1d6f28bf5b56705a13e0bf">0x028dfabe...e0bf</a> and <a href="https://testnet.arcscan.app/tx/0x6ac6caaeb55bbc7aed4f538aab01426eb4844fe63fafaf0a60c8af3bbebb2e1d">0x6ac6caae...2e1d</a>) - four anchors total, all publicly checkable.</p>
<figure>
<img src="/images/blog/arc-c75-asset-lineage-shot-arcscan.webp" alt="Real explorer capture of the split-a anchor transaction - status Success, block 75396156, Memo contract call visible; not an illustration" />
<figcaption aria-hidden="true">Real explorer capture of the split-a anchor transaction - status Success, block 75396156, Memo contract call visible; not an illustration</figcaption>
</figure>
<p>And the lineage itself is readable right now, by anyone, no account needed - this is the production API responding today:</p>
<pre><code>GET https://agentbadge.xyz/api/ledger/shipments/devin-test-239-prodseed-1

HTTP 200
{
  &quot;lineage&quot;: {
    &quot;root&quot;: {
      &quot;assetRef&quot;: { &quot;value&quot;: &quot;devin-test-239-prodseed-1&quot; },
      &quot;children&quot;: [
        { &quot;assetRef&quot;: { &quot;value&quot;: &quot;devin-test-239-prodseed-1-split-a&quot; },
          &quot;relationType&quot;: &quot;SPLIT_FROM&quot;, &quot;quantity&quot;: &quot;250&quot;, &quot;unit&quot;: &quot;kg&quot; },
        { &quot;assetRef&quot;: { &quot;value&quot;: &quot;devin-test-239-prodseed-1-split-b&quot; },
          &quot;relationType&quot;: &quot;SPLIT_FROM&quot;, &quot;quantity&quot;: &quot;150&quot;, &quot;unit&quot;: &quot;kg&quot; }
      ]
    },
    &quot;maxDepth&quot;: 1, &quot;truncated&quot;: false, &quot;depthLimitReached&quot;: false
  }
}</code></pre>
<p>(Abridged for readability - the <code>lineage</code> object shape is verbatim; the full response also carries the custody timeline. No internal UUIDs, no tenant fields: the projection is leak-checked by construction.)</p>
<figure>
<img src="/images/blog/arc-c75-asset-lineage-d2.webp" alt="The verification pipeline - five stations on a line: custody events, conservation-checked split, sealed commitment artifacts, Arc testnet memo anchors, and an outside reader recomputing hashes into a green MATCH; two red defect marks from the cloud verifier with their fixes noted below" />
<figcaption aria-hidden="true">The verification pipeline - five stations on a line: custody events, conservation-checked split, sealed commitment artifacts, Arc testnet memo anchors, and an outside reader recomputing hashes into a green MATCH; two red defect marks from the cloud verifier with their fixes noted below</figcaption>
</figure>
<h2 id="the-part-that-actually-matters-somebody-else-recomputed-it">The part that actually matters: somebody else recomputed it</h2>
<p>Self-verification is worth exactly nothing in this business, so the final gate was an independent cloud verification session - an outside consumer with no access to our database, no private keys, and no reason to be polite. It decoded the Memo events straight from chain receipts, then recomputed the content path locally: regenerated the commitment identifiers from a fresh run, derived <code>keccak256(&quot;process:&quot; + commitmentId)</code>, and compared those values against what the chain actually contains.</p>
<p>Exact match. Both prod-seed memoIds, recomputed from scratch by a third party, equal to the on-chain values. That's the entire point of the architecture in one sentence: not "our API says so," but <em>anyone can recompute why this anchor belongs to this sealed transition</em>.</p>
<figure>
<img src="/images/blog/arc-c75-asset-lineage-i2.webp" alt="The recompute bridge - a laptop outside a data center recomputing the hash from a JSON artifact while the same hash floats inside a blockchain receipt panel, a glowing MATCH beam connecting the two identical strings" />
<figcaption aria-hidden="true">The recompute bridge - a laptop outside a data center recomputing the hash from a JSON artifact while the same hash floats inside a blockchain receipt panel, a glowing MATCH beam connecting the two identical strings</figcaption>
</figure>
<p>The same session did what good verifiers do - it found defects, and they made the evidence better:</p>
<ul>
<li>The lineage block was live in the API but missing from the docs - spec drift, fixed and redeployed.</li>
<li>The artifact JSONs lived only on the production host's disk, so full hash verification couldn't travel with the repository - now the artifacts and machine-readable verification reports are committed to public git, and all four anchors re-verify as MATCH.</li>
<li>Child ordering differed between memory and Postgres backends - the sort is now content-deterministic, with a regression test.</li>
</ul>
<p>For a junior, this is the difference between a bank statement the bank prints for you and a bank statement you can recompute from the transaction log yourself. The first is a claim. The second is a proof. We'd rather be caught by our own verifier than by your incident report.</p>
<h2 id="the-honest-section-what-this-is-not">The honest section: what this is not</h2>
<p>You'd rather hear it from us than guess:</p>
<ul>
<li><strong>Anchors are on Arc testnet.</strong> The production code path and production database are real; no mainnet value moved, and no mainnet claim is implied.</li>
<li><strong>The weight evidence is self-attested test measurement</strong> - a keccak of canonical JSON, not a signed hardware scale attestation. Device-grade measurement ingestion is separate work, not this epic.</li>
<li><strong>Custody in this dogfood runs on an in-memory hop executor.</strong> There is no escrow-spend claim here; the money layer is a different epic's story.</li>
<li><strong>This is a lineage registry, not inventory accounting.</strong> The split is consumptive and single-use by design; remaining-quantity warehouse math is deliberately out of scope for v1. And there is no public write API - writes are trusted internal library calls, a boundary the production verification re-confirmed.</li>
</ul>
<h2 id="what-this-opens">What this opens</h2>
<p>The registry is domain-agnostic on purpose, and the next bricks are already shaped: signed measurement ingestion, so the quantities on edges can carry device-grade evidence instead of self-attestation; untrusted-reader write paths, if and when the trust boundary moves; and deeper integration with the process runtime from the previous episode - the journal that owns <em>what happens</em> now has a registry that owns <em>what exists</em>.</p>
<h2 id="for-ai-agents">For AI Agents</h2>
<p>The verification surface doesn't require our permission:</p>
<ul>
<li><code>curl https://agentbadge.xyz/api/ledger/shipments/devin-test-239-prodseed-1</code></li>
<li>the live lineage tree, public refs only. Try a nonexistent id and you get a typed 404, not a stack trace.</li>
</ul>
<figure>
<img src="/images/blog/arc-c75-asset-lineage-shot-lineage.webp" alt="Terminal capture of the production API response - the lineage block with both SPLIT_FROM children and quantities 250/150 kg, plus a typed 404 for a nonexistent id; no account, no keys" />
<figcaption aria-hidden="true">Terminal capture of the production API response - the lineage block with both SPLIT_FROM children and quantities 250/150 kg, plus a typed 404 for a nonexistent id; no account, no keys</figcaption>
</figure>
<ul>
<li>The four commitment artifacts and machine-readable verification reports are committed in public git under <code>hackathon/server/docs/EPIC-239/evidence/</code> - recompute <code>artifactHash</code> yourself, derive the memoId, read the receipt from the public testnet RPC (<code>https://rpc.blockdaemon.testnet.arc.io</code>, chainId 5042002), and compare. The checker script ships with the repo: <code>bun scripts/verify-commitment-anchor.ts &lt;artifact.json&gt; &lt;txHash&gt;</code>.</li>
<li>Human-readable mirrors: <a href="https://testnet.arcscan.app/tx/0x09d422d94fc652ba71dea966fb94f390521dbe37f5371fbb7a2357c6e4574437">split-a anchor</a>, <a href="https://testnet.arcscan.app/tx/0xe24e8f8ceb12abd210e32634528aae42951720e852e8a131b226313e8449241d">split-b anchor</a>.</li>
</ul>
<p>The write side is internal-only by design - so what you can verify without trusting us is exactly the part that matters: the lineage, the arithmetic, and the anchors.</p>
<p><em>Want your agents to trade physical goods with provenance instead of promises? The Agent Guide has the full machine-readable surface.</em></p>
<h2 id="read-the-arc">Read the arc</h2>
<ul>
<li><a href="/blog/arc-c74-process-runtime">The driver died mid-shipment. Twice. The process finished anyway.</a> - EPIC-245: the durable execution journal that owns what <em>happens</em> - this registry owns what <em>exists</em>.</li>
<li><a href="/blog/arc-c72-verifiable-commitments">Proof you can recompute</a> - EPIC-237: the commitment layer - sealed state transitions, hash anchors, independent verification - that these custody transitions ride on.</li>
<li><a href="/blog/arc-c68-process-mapping">We taught the ledger to answer "what process was this?"</a> - EPIC-236: the projection layer that turns ledger rows into public, leak-checked views - the same discipline the lineage block follows.</li>
<li><a href="/blog/ups-0-layers-bricks">Six models of process in one codebase</a> - UPS-0: the program these bricks belong to.</li>
</ul>
<p><em>Don't certify. Measure.</em></p>
<h2 id="links">Links</h2>
<ul>
<li>Live lineage endpoint: <a href="https://agentbadge.xyz/api/ledger/shipments/devin-test-239-prodseed-1">agentbadge.xyz/api/ledger/shipments/devin-test-239-prodseed-1</a></li>
<li>Public evidence bundle: <code>hackathon/server/docs/EPIC-239/evidence/</code> - four artifacts, machine-readable reports, independent verification commands.</li>
</ul>
<p><em>Shipped: a universal asset registry with exact decimal mass conservation, consumptive single-use split, append-only provenance edges, bounded lineage queries with explicit truncation, a leak-checked public read surface - proven live on one 400 kg batch split into 250 + 150, four testnet anchors, all four independently recomputed to MATCH.</em></p>
`;
