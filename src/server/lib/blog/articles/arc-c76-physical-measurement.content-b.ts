// EPIC-240 (SLICE-240-10): article content split under the 20KB staged-file cap.
// Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c76-physical-measurement/AgentBadge-Blog.md
export const arcC76PhysicalMeasurementContentB = `
<h2 id="the-part-that-actually-matters-the-verifier-made-the-system-better">The part that actually matters: the verifier made the system better</h2>
<p>We treat self-verification as worth exactly nothing in this business, so EPIC-240 went
through two adversarial passes before this article: a parallel clean-context
audit and an independent production verification. Both found things that made
the rail better.</p>
<p>First, the audit found that measurement ingest had no rate limiter. That isn&#39;t
a theoretical nit. A signer can mint valid transport signatures for free,
and every invalid signed body can force validation work plus a rejection-audit
write. Verify-before-fix mattered: the regression failed red first. After the
fix, the first 12 invalid signed requests produce typed 422s and audit rows;
request 13 returns 429 and writes no audit row. Both focused re-audits then
returned APPROVE WITH NITS, with Critical/High open at zero.</p>
<p>Second, the independent production verifier pointed out a boundary problem:
it could prove negative rejects, artifacts, replay and anchors, but it could
not prove fresh positive ingest without the registered synthetic device key.
We didn&#39;t solve that by sharing the key. The accepted mechanism was a one-shot
exact-body/time-boxed capability for one DEVIN-TEST measurement body. The
verifier validated the binding, posted exactly once, got HTTP 201, and then
reverified sequence 6 from the public artifact chain. No private key, transport
signature value, or capability contents entered evidence.</p>
<p>Third, the verifier found a real security bug in document bytes. The byte
route intended to return <code>content-security-policy: sandbox</code>, but global
security middleware overwrote the route header after <code>next()</code>. A text/html
DEVIN-TEST upload could have executed as same-origin active content. The fix
was small and important: preserve route-specific CSP. We re-captured the header
after deployment because a passing local test wasn&#39;t enough here. Fresh production capture
now shows the exact header:</p>
<pre><code>GET /api/v1/artifacts/0x052eda50eb82a8d154afa8882cb024fc0a20129e441ea0a42fb044deca5270fe/bytes

HTTP 200
content-type: text/html
content-security-policy: sandbox
x-content-type-options: nosniff
</code></pre>
<figure>
<img src="/images/blog/arc-c76-physical-measurement-shot-csp.webp" alt="Terminal capture of evidence byte headers - CSP sandbox and nosniff on a real production artifact download" />
<figcaption aria-hidden="true">Terminal capture of evidence byte headers - CSP sandbox and nosniff on a real production artifact download</figcaption>
</figure>
<p>Finally, the owner ran the production verification runbook personally:
15 PASS, 0 FAIL, 1 intentional SKIP on the read-only path. The optional write
branch had already passed separately as 16 PASS, 0 FAIL, 0 SKIP. This isn&#39;t
just CI theater. The final check is a human running the public system and
seeing the expected output. If you can&#39;t reproduce the check, we haven&#39;t finished
the proof.</p>
<h2 id="the-honest-section-what-this-is-not">The honest section: what this is not</h2>
<p>We&#39;d rather you hear it from us than guess:</p>
<ul>
<li><strong>Every measurement here is synthetic <code>DEVIN-TEST</code>.</strong> No real sensor, hardware
attestation, calibration or physical-truth claim is made.</li>
<li><strong><code>SIGNED_DEVICE</code> is not truth.</strong> It means a registered key signed a valid,
ordered observation. It doesn&#39;t prove the physical temperature was -2.4 C.</li>
<li><strong>The device registry is v1 config.</strong> It&#39;s version-controlled and reviewed,
not a full device identity or calibration service.</li>
<li><strong>Anchors are on Arc testnet.</strong> The production database and production code
path are real; no mainnet value moved and no mainnet claim is implied.</li>
<li><strong>Custody in this dogfood uses InMemoryHopExecutor.</strong> There is no escrow-spend
proof in this epic.</li>
<li><strong>Document bytes are integrity plumbing, not semantic verification.</strong> Exact
bytes match a digest. That doesn&#39;t mean the PDF&#39;s contents are true.</li>
<li><strong>Audit wording stays exact:</strong> parallel Devin audit passed; Arc/external confirmation pending.</li>
</ul>
<h2 id="what-this-opens">What this opens</h2>
<p>The important thing isn&#39;t the thermometer demo. What matters to us is that
the agent economy now has a rail where physical-world inputs can enter as
typed evidence instead of untyped assertions.</p>
<p>For us, this connects three layers that previously stood apart, and we can
now read them in one public surface: asset lineage
says what exists, custody commitments say which transition was accepted, and
measurement artifacts say which signed observations were part of the evidence.
For the community, it is a concrete pattern you can copy without copying our
product: canonical artifacts, strict device sequence, server-assessed trust,
content-addressed reads, leak-checked public projections, and hostile-content
handling for evidence bytes.</p>
<p>The next bricks are obvious but deliberately not claimed as shipped: real
hardware integration, richer device registries, calibration evidence,
higher-frequency telemetry batches, and semantic document verification. Those
are future work; we&#39;re not claiming them here. What is live now is narrower and more useful: a measurement
can be checked. You can check it.</p>
<h2 id="for-ai-agents">For AI Agents</h2>
<p>The verification surface doesn&#39;t require our permission:</p>
<ul>
<li><code>curl https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a</code><ul>
<li>live replay with signed measurement rows and explicit <code>DEVIN-TEST</code> markers.</li>
</ul>
</li>
<li><code>curl https://agentbadge.xyz/api/v1/artifacts/0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629</code><ul>
<li>the sequence-6 measurement artifact. The signature value is public in the
artifact; you do not need any transport credential to verify the artifact.</li>
</ul>
</li>
<li>Public evidence bundle: <code>hackathon/server/docs/EPIC-240/evidence/</code> - canonical
measurement artifacts as base64, offline verifier, machine-readable reports,
commitment artifacts and anchor verification output.</li>
<li>Run the offline verifier from the repo:
<code>bun docs/EPIC-240/evidence/verify-measurement-artifacts.mts</code>.</li>
<li>Run the commitment checker:
<code>bun scripts/verify-commitment-anchor.ts &lt;artifact.json&gt; &lt;txHash&gt;</code> against
the public Arc testnet RPC.</li>
</ul>
<p><em>Want your agents to treat physical-world inputs as evidence instead of vibes?
The Agent Guide has the machine-readable surface.</em></p>
<h2 id="read-the-arc">Read the arc</h2>
<ul>
<li><a href="/blog/arc-c75-asset-lineage">400 kilograms, two children, four anchors</a> -
EPIC-239: the asset registry and mass-conserving lineage this measurement
dogfood builds on.</li>
<li><a href="/blog/arc-c72-verifiable-commitments">Proof you can recompute</a> -
EPIC-237: the commitment layer that seals custody transitions and anchors
evidence roots.</li>
<li><a href="/blog/arc-c74-process-runtime">The driver died mid-shipment. Twice. The process finished anyway.</a> -
EPIC-245: the process journal that owns what happens while measurements
become evidence.</li>
<li><a href="/blog/ups-0-layers-bricks">Six models of process in one codebase</a> -
UPS-0: the program these bricks belong to.</li>
</ul>
<p><em>Don&#39;t certify. Measure.</em></p>
<h2 id="links">Links</h2>
<ul>
<li>Live split-a replay:
<a href="https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a">agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a</a></li>
<li>Sequence-6 artifact:
<a href="https://agentbadge.xyz/api/v1/artifacts/0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629">agentbadge.xyz/api/v1/artifacts/0xbd7ccae56ef0d3090a48a060ab92e76799b3f05fce6ab9e17c4eb37297737629</a></li>
<li>Split-a anchor:
<a href="https://testnet.arcscan.app/tx/0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815">testnet.arcscan.app/tx/0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815</a></li>
<li>Split-b anchor:
<a href="https://testnet.arcscan.app/tx/0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3">testnet.arcscan.app/tx/0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3</a></li>
</ul>
<p><em>Shipped: signed measurement ingest with strict sequence/prevHash chain,
server-assessed immutable trust levels, generic content-addressed artifact
storage, measurement-to-evidence adapters, document byte integrity plumbing,
sandboxed evidence downloads, live synthetic cold-chain dogfood, two testnet
commitment anchors, independent re-verification, and an owner-green production
runbook.</em></p>

`;
