// EPIC-240 (SLICE-240-10): article content split under the 20KB staged-file cap.
// Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c76-physical-measurement/AgentBadge-Blog.md
export const arcC76PhysicalMeasurementContentA = `
<p><em>This is part of the Arc campaign series. Previous published episode:
<a href="/blog/arc-c75-asset-lineage">400 kilograms, two children, four anchors</a> (EPIC-239).
This article is EPIC-240: physical measurement - the layer that turns telemetry
from a claim into evidence a third party can recompute.</em></p>
<h2 id="the-problem-a-measurement-is-just-a-sentence-until-someone-can-check-it">The problem: a measurement is just a sentence until someone can check it</h2>
<p>Here is the small lie every dashboard tells by omission, and we&#39;ve believed it ourselves: a number appears on
the screen, and the very fact that it is displayed makes it feel like evidence.
Minus two point five degrees Celsius. Humidity normal. Weight accepted. The UI
doesn&#39;t know whether a sensor actually produced that number, whether a backend
job typed it in, whether someone replayed yesterday&#39;s payload, or whether the
same device skipped half of its sequence and nobody noticed. We can&#39;t tell either.</p>
<p>For a junior: imagine a school exam where you write the answers,
sign the paper, grade it yourself, and write &quot;verified&quot; at the top. The
signature may be real. The paper may even contain correct answers. But the
word &quot;verified&quot; means nothing, because you are both the person making the claim
and the person grading it.</p>
<p>That is the default state of most telemetry. Devices emit readings. Servers
store them. Charts render them. Nothing in that chain automatically proves
who signed the reading, whether it is the next reading in the device&#39;s own
history, whether it is bound to the physical object it claims to describe,
or whether the server changed its mind later.</p>
<p>If software agents are going to act on physical-world inputs, that gap isn&#39;t
academic for us. An agent doesn&#39;t need a pretty chart. It needs to know whether the
input may enter evidence at all.</p>
<h2 id="measurement-integrity-is-a-solved-problem---everywhere-except-software">Measurement integrity is a solved problem - everywhere except software</h2>
<p>Industries that move food, medicine, chemicals and machines already know that
measurements are not decoration. Cold-chain logistics treats temperature as a
controlled input because the wrong reading can turn a safe shipment into a
recall. Laboratories chain calibration certificates because an instrument is
only useful if its state at the time of measurement is knowable. Industrial
systems keep audit trails because after an incident &quot;the dashboard looked fine&quot;
is not an answer.</p>
<p>The pattern is always the same, and it&#39;s worth saying slowly. Identity of the
measuring device. Integrity of the reading. Ordering over time. Evidence of the
object&#39;s identity. A trust decision made by someone other than the thing being
measured.</p>
<p>Software often skips all five because they&#39;re inconvenient. A row in a
database is easier. EPIC-240 is our refusal to keep doing that inside the
agent economy.</p>
<h2 id="what-shipped-the-rail-from-reading-to-evidence">What shipped: the rail from reading to evidence</h2>
<p>EPIC-240 adds a measurement rail with five deliberately boring pieces. We wanted
boring here, because boring is what you can verify:</p>
<ul>
<li><strong>Immutable typed artifacts</strong> - a MeasurementObservation is canonical JSON,
stored by content hash. The stored canonical text is the digest source of
truth. Change one byte and the artifact digest no longer matches.</li>
<li><strong>Signed ingest</strong> - the device signs the unsigned observation with EIP-191
over RFC 8785 canonical JSON. The artifact hash is different: it covers the
full artifact including the signature. The signable payload and the artifact
hash are separate names because confusing them is how verification systems
quietly break.</li>
<li><strong>Strict sequence and previous-hash chain</strong> - the first accepted sequence
for a device/property stream is exactly 1. After that the server accepts only
<code>lastAccepted + 1</code>, and <code>previousRecordHash</code> must match the predecessor&#39;s
artifact digest. Rejected attempts are append-only audit rows, not silent
rewrites.</li>
<li><strong>Server-assessed trust</strong> - payload <code>trustLevel</code> is only what the sender
declares. The server assesses trust once at ingest from the version-controlled
device registry and stores that as immutable <code>assessedTrustLevel</code>. The
thermometer cannot grade itself.</li>
<li><strong>Evidence adapters</strong> - a measurement is not an economic event. Only its
digest, type, issuer and URI enter evidence sets. Canonical process evidence
keeps the device ActorRef; a separate adapter exists for the legacy
econ-events write schema because pretending those schemas are identical would
hide a real boundary we don&#39;t want to maintain.</li>
</ul>
<p>Then there is the unglamorous production surface: payload caps, rate limits,
typed errors, OpenAPI entries, route tests, content-addressed reads, and a
document evidence rail that verifies exact bytes against a declared digest.</p>
<figure>
<img src="/images/blog/arc-c76-physical-measurement-d1.webp" alt="The measurement pipeline - device signature, strict validation, artifact store, server-assessed trust, evidence adapter and public recomputation" />
<figcaption aria-hidden="true">The measurement pipeline - device signature, strict validation, artifact store, server-assessed trust, evidence adapter and public recomputation</figcaption>
</figure>
<h2 id="three-concrete-examples-of-why-this-is-useful">Three concrete examples of why this is useful</h2>
<h3 id="example-1-for-us-the-cold-chain-demo-stopped-being-theatre">Example 1: for us, the cold-chain demo stopped being theatre</h3>
<p>EPIC-239 already proved that our 400 kg batch could split into 250 kg and 150 kg
children with exact conservation. But a batch without measurements is still a
story about objects, not conditions. EPIC-240 puts signed temperature evidence
into the same public replay.</p>
<p>The parent shipment carries sequence 1. Split-a carries sequences 2 and 3.
Split-b carries sequences 4 and 5. The public response says exactly what kind
of evidence this is: <code>assessedTrustLevel: SIGNED_DEVICE</code>,
<code>verificationStatus: verified-artifact-and-accepted-ingest</code>, and
<code>testDataMarker: DEVIN-TEST</code>. Not hidden test data. Not fake production
measurements. Explicit synthetic rails.</p>
<h3 id="example-2-for-the-community-the-verification-does-not-need-our-database">Example 2: for the community, the verification does not need our database</h3>
<p>The artifact endpoint returns canonical JSON by digest. The offline verifier
takes six public artifact files, recomputes artifact hashes, recovers the
EIP-191 signer, compares it with the registry address, and walks every
<code>previousRecordHash</code> link. Result: <code>allPass: true</code> for sequence 1 through 6.</p>
<p>That&#39;s the difference between &quot;trust our API&quot; and &quot;here is the chain, check
it yourself&quot;. The useful pattern is not our specific thermometer. It is the
proof shape: canonical artifact, signer recovery, strict sequence, public
content addressing.</p>
<h3 id="example-3-for-integrators-evidence-bytes-are-served-as-hostile-input">Example 3: for integrators, evidence bytes are served as hostile input</h3>
<p>Measurements are not the only evidence. Supply chains still produce packing
lists, photos, certificates and PDFs. EPIC-240&#39;s document rail stores exact
bytes only after recomputing the declared content digest. The byte endpoint
preserves the declared media type for retrieval, but serves it with
<code>content-security-policy: sandbox</code> and <code>x-content-type-options: nosniff</code>.</p>
<p>That detail matters to us. Evidence bytes are attacker-controlled content. If your
evidence viewer can execute the evidence, you&#39;ve built an exploit delivery
mechanism with good typography.</p>
<h2 id="the-live-proof-six-readings-one-chain-two-anchors">The live proof: six readings, one chain, two anchors</h2>
<p>We started the live run from the EPIC-239 lineage shape: one 400 kg parent batch,
split into 250 kg and 150 kg children. Then we signed and ingested five synthetic temperature
observations through the real production path. A
sixth came later during independent re-verification.</p>
<table>
<thead>
<tr>
<th align="right">seq</th>
<th>subject</th>
<th align="right">value</th>
<th>artifact digest</th>
</tr>
</thead>
<tbody><tr>
<td align="right">1</td>
<td>parent batch</td>
<td align="right">-2.500 Cel</td>
<td><code>0x62a9ad2c...de2d5</code></td>
</tr>
<tr>
<td align="right">2</td>
<td>split-a, 250 kg</td>
<td align="right">-2.400 Cel</td>
<td><code>0xdf84cd3b...43db</code></td>
</tr>
<tr>
<td align="right">3</td>
<td>split-a, 250 kg</td>
<td align="right">-2.375 Cel</td>
<td><code>0xd106fda5...81f69</code></td>
</tr>
<tr>
<td align="right">4</td>
<td>split-b, 150 kg</td>
<td align="right">-1.900 Cel</td>
<td><code>0x4df8b5e7...577e9</code></td>
</tr>
<tr>
<td align="right">5</td>
<td>split-b, 150 kg</td>
<td align="right">-1.875 Cel</td>
<td><code>0xad60b8aa...49b1</code></td>
</tr>
<tr>
<td align="right">6</td>
<td>split-a, fresh positive ingest</td>
<td align="right">-2.125 Cel</td>
<td><code>0xbd7ccae5...7629</code></td>
</tr>
</tbody></table>
<p>The public replay is readable right now, no account needed:</p>
<pre><code>GET https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a

HTTP 200
{
  &quot;shipmentId&quot;: &quot;devin-test-240-prodseed-1-split-a&quot;,
  &quot;measurements&quot;: [
    {
      &quot;artifactDigest&quot;: &quot;0xdf84cd3b9cba952344373133568444fba9ee7bb49037fd06ef0fab12a44c43db&quot;,
      &quot;artifactUri&quot;: &quot;/api/v1/artifacts/0xdf84cd3b9cba952344373133568444fba9ee7bb49037fd06ef0fab12a44c43db&quot;,
      &quot;property&quot;: &quot;temperature&quot;,
      &quot;value&quot;: &quot;-2.400&quot;,
      &quot;unit&quot;: &quot;Cel&quot;,
      &quot;sequenceNumber&quot;: 2,
      &quot;declaredTrustLevel&quot;: &quot;DECLARED&quot;,
      &quot;assessedTrustLevel&quot;: &quot;SIGNED_DEVICE&quot;,
      &quot;verificationStatus&quot;: &quot;verified-artifact-and-accepted-ingest&quot;,
      &quot;testDataMarker&quot;: &quot;DEVIN-TEST&quot;
    }
  ]
}
</code></pre>
<p>(Abridged for readability. Split-a has a second measurement at sequence 3;
the parent and split-b responses carry their own rows. The measurement block
leak scan is clean: no internal UUIDs, no tenant fields, no transport
signatures.)</p>
<figure>
<img src="/images/blog/arc-c76-physical-measurement-shot-replay.webp" alt="Terminal capture of the production replay response - signed measurement rows with artifact digests, assessed trust and DEVIN-TEST markers" />
<figcaption aria-hidden="true">Terminal capture of the production replay response - signed measurement rows with artifact digests, assessed trust and DEVIN-TEST markers</figcaption>
</figure>
<p>The two child custody transitions then went through the commitment pipeline.
Their evidence roots include measurement artifact digests. The sealed
commitments were anchored on Arc testnet:</p>
<table>
<thead>
<tr>
<th>child</th>
<th>txHash</th>
<th align="right">block</th>
<th>independent check</th>
</tr>
</thead>
<tbody><tr>
<td>split-a</td>
<td><a href="https://testnet.arcscan.app/tx/0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815">0x26f32226...6815</a></td>
<td align="right">75420183</td>
<td>MATCH</td>
</tr>
<tr>
<td>split-b</td>
<td><a href="https://testnet.arcscan.app/tx/0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3">0x1bde4928...cdb3</a></td>
<td align="right">75420230</td>
<td>MATCH</td>
</tr>
</tbody></table>
<figure>
<img src="/images/blog/arc-c76-physical-measurement-shot-arcscan.webp" alt="Real Arcscan capture of the split-a anchor transaction - status Success, block 75420183, Memo contract call visible; not an illustration" />
<figcaption aria-hidden="true">Real Arcscan capture of the split-a anchor transaction - status Success, block 75420183, Memo contract call visible; not an illustration</figcaption>
</figure>
<p>For the article bridge, we reran the public verification path ourselves. The offline
measurement verifier returned <code>allPass: true</code> for sequence 1 through 6. The
commitment checker returned <code>memoId</code>, <code>memoData</code> and <code>sealedField</code> true for
both anchors.</p>
<figure>
<img src="/images/blog/arc-c76-physical-measurement-i2.webp" alt="The recompute bridge - a laptop outside the data center shows six artifact cards, allPass true, and two MATCH beams reaching a public blockchain receipt" />
<figcaption aria-hidden="true">The recompute bridge - a laptop outside the data center shows six artifact cards, allPass true, and two MATCH beams reaching a public blockchain receipt</figcaption>
</figure>
<figure>
<img src="/images/blog/arc-c76-physical-measurement-d2.webp" alt="The proof pipeline - six artifact pages chain into evidence roots, two commitments anchor on testnet, and an outside verifier recomputes MATCH" />
<figcaption aria-hidden="true">The proof pipeline - six artifact pages chain into evidence roots, two commitments anchor on testnet, and an outside verifier recomputes MATCH</figcaption>
</figure>

`;
