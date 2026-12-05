export const arcC75AssetLineageContentTail = `<h2 id="the-honest-section-what-this-is-not">The honest section: what this is not</h2>
<p>You'd rather hear it from us than guess:</p>
<ul>
<li><strong>Anchors are on Arc testnet.</strong> The production code path and production database are real; no mainnet value moved, and no mainnet claim is implied.</li>
<li><strong>The weight evidence is self-attested test measurement</strong> - a keccak of canonical JSON, not a signed hardware scale attestation. Device-grade measurement ingestion is separate work, not this epic.</li>
<li><strong>Custody in this dogfood runs on an in-memory hop executor.</strong> There is no escrow-spend claim here; the money layer is a different epic's story.</li>
<li><strong>This is a lineage registry, not inventory accounting.</strong> The split is consumptive and single-use by design; remaining-quantity warehouse math is deliberately out of scope for v1. And there is no public write API - writes are trusted internal library calls, a boundary the production verification re-confirmed.</li>
<li><strong>This is not a cross-registry uniqueness or lien registry.</strong> For the 400 kg batch split into 250 kg and 150 kg, the invariant stops a second split inside AgentBadge. Outside that registry, the invariant is silent: it can't show whether the same physical batch was represented, split or pledged inside a system we don't run. The 4 Arc anchors prove these records were not rewritten. They are not a cross-registry uniqueness or lien registry. Closing that gap takes a shared claims layer participants actually check, plus a stronger binding between the physical batch and its asset identity. Hash anchoring alone doesn't close it.</li>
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
