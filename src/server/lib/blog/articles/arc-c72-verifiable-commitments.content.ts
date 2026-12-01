/**
 * EPIC-237 · arc C72 — Commitment-Anchor Layer: state transitions become
 * signed artifacts whose keccak hash is stamped into a public Memo
 * contract on Arc testnet. Third-party verify = recompute hash + decode
 * on-chain Memo event, no keys or DB. First live run fired the heal path
 * ("already known" → findAnchor by memoId + senderMatch → ANCHORED) that
 * the 8-round audit hardened. External replay: MATCH on all fields (EN).
 * Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c72-verifiable-commitments/AgentBadge-Blog.md
 */
export const arcC72VerifiableCommitmentsContent = `
<h2>The problem: "trust me, it happened" is not a receipt</h2>

<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c71-explorer-api">a museum window on our agent economy</a> (EPIC-267). This article is EPIC-237: the commitment-anchor layer - how a state transition becomes a promise a third party can check.</em></p>

<p>Our ledger records events: a handoff, a verification, a payment. Those rows are append-only and honest about what occurred. But a decision built on top of them - "this transition is accepted, here is the signed record saying so" - lived only inside our system. You could see a commitment, but you had to trust we didn't edit it afterwards. You could hear it was anchored somewhere, but you had to trust we really sent it.</p>

<p><em>For a junior: imagine a notary's office. The ledger is the stack of documents on the desk - real, ordered, untouchable. A commitment is what the notary does to them: reads the documents, checks the rules, signs a certificate, and stamps its serial number into a public registry book that sits outside the office, where anyone can flip to that page later. If the office swaps the certificate for a fake one, the registry page won't match. EPIC-237 built that registry stamp.</em></p>

<figure><img src="/images/blog/arc-c72-verifiable-commitments-i2.webp" alt="The notary at work - a robot agent checks event documents against a policy rulebook and presses a wax-stamp seal onto a certificate; the stamped serial number is already written in a public registry book on a lectern outside the boundary" /><figcaption>Figure — the notary at work: event documents checked against the policy rulebook, a wax-stamp seal pressed onto the certificate, its serial already written in the public registry book.</figcaption></figure>

<h2>What shipped: event in, hash out, proof by anyone</h2>

<p>The pipeline, end to end - all of it running today:</p>

<ul>
<li><strong>Candidate</strong> - the adapter turns a verify event's projection plus its causation hops (handoff, settlement) into a typed candidate. A verdict-only causation list is rejected at build time.</li>
<li><strong>Verify</strong> - a central service checks the candidate against the registered policy: actors resolve on real identity rails, evidence types match, the transition is allowed. It returns ACCEPTED or named reason codes, and the verdict binds the policy's content hash, not its display name.</li>
<li><strong>Seal</strong> - deterministic id plus EIP-712 signature under <code>AgentBadgeCommitment/1</code>. Repeat a create, get <code>EXISTS</code>; change a sealed field, get <code>COMMITMENT_CONFLICT</code> with a diff list.</li>
<li><strong>Anchor</strong> - the outbox sends exactly one call to the Memo contract: <code>memo(target, "0x", memoIdFor("process", commitmentId), artifactHash)</code>. Only the hash goes on-chain. PENDING, ANCHORED, FAILED_FINAL; eight attempts, backoff, manual <code>retry()</code> for humans.</li>
</ul>

<figure><img src="/images/blog/arc-c72-verifiable-commitments-d1.webp" alt="The whole pipeline on one card - ledger events flow into a candidate, through the verify gate, into seal and artifact, then the anchor outbox drops it into the Memo contract; a second lane shows the integrity gate that runs before the wire" /><figcaption>Figure — the full pipeline on a real live run: shipment dogfood-1794151620383 (13 events, 3 custody hops) flows through candidate, verify (delivery-accept/1 → ACCEPTED), seal (commitmentId 0x1605da59…, artifactHash 0x8c815185…) and the anchor outbox into the Memo contract at block 74887931; below, the integrity gate that runs before the wire.</figcaption></figure>

<h2>The live run: the audit's weirdest fix fired immediately</h2>

<p>Here is the real log from the first end-to-end run on Arc testnet (chain 5042002). Watch the last three lines:</p>

<pre><code>net=testnet chain=5042002 memo=0x5294E992…e505 ops=0xc9fA59e8…CC56
[candidate] +8ms
[verify] +2ms            verdict ACCEPTED (policy delivery-accept/1)
[commit] +15ms           commitmentId=0x1605da59…9f78e
                         artifactHash=0x8c815185…ae1d5
pending row (attempts=4) - inline retry()
  send → "Nonce already known"          (an earlier send already landed)
  findAnchor → "commitment anchor healed from chain"
               txHash=0x8e9cf4cc…, block 74887931
[anchor] +25199ms</code></pre>

<p>The send was rejected with "already known" - a transaction from an earlier attempt had actually confirmed on-chain but never got recorded locally. The naive outbox design would've burned retries and possibly double-sent. Instead, the heal path fired: before resending, the engine looked the commitment up on the chain by memoId <strong>and</strong> sender address, found the confirmed memo, and wrote ANCHORED from chain truth.</p>

<p>That wasn't luck - it was rounds five and six of the audit. The reviewer found that healing only ran on the first attempt (a post-confirm gap let duplicates through), and that an unfiltered lookup could heal onto a squatter's memo. Fixes: consult the chain on <strong>every</strong> attempt, heal only when <code>senderMatch === true</code>. First live run, both fixes mattered.</p>

<figure><img src="/images/blog/arc-c72-verifiable-commitments-d2.webp" alt="The heal path vs the naive path - top lane: send, Nonce already known, findAnchor checks memoId + senderMatch, memo found at block 74887931, status ANCHORED; bottom lane greyed out: resend anyway, struck-through duplicate and squatter heal" /><figcaption>Figure — the heal path vs the naive path: after 'Nonce already known', findAnchor runs on every attempt, requires memoId lookup + senderMatch, finds the memo at block 74887931 and writes ANCHORED from chain truth; the greyed lane shows the resend-anyway path we deliberately don't take.</figcaption></figure>

<h2>Verify it yourself - that's the whole point</h2>

<p>You only need two things: the transaction hash <code>0x8e9cf4cc47dc086eb81fbe79816f9e2714258c709403b298abf689e1f629a1c1</code> and any public JSON-RPC endpoint for Arc testnet:</p>

<pre><code>curl -s -X POST https://rpc.blockdaemon.testnet.arc.io \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt",
       "params":["0x8e9cf4cc47dc086eb81fbe79816f9e2714258c709403b298abf689e1f629a1c1"]}'</code></pre>

<p>In the receipt, find the log emitted by the Memo contract (<code>0x5294E992…e505</code>): <code>topics[3]</code> is the memoId <code>0xab5cefae…f3e2a1</code> - derived from the commitment id, isn't stored anywhere special - and the log <code>data</code> carries <code>0x8c815185…ae1d5</code>, the keccak256 of the canonical artifact. <code>topics[1]</code> is our ops sender. Recompute the hash from the artifact file and compare: match, or someone's lying. An external agent (a cloud Devin session with no repo access) ran this exact check independently and got MATCH on all three fields - memoId, memoData, sealed hash - plus a recovered EIP-712 signature on chain id 5042002.</p>

<figure><img src="/images/blog/arc-c72-verifiable-commitments-shot-receipt.webp" alt="The actual public JSON-RPC response - eth_getTransactionReceipt with blockNumber 0x476b2fb, status Success, the Memo event topics carrying sender + memoId, and the data tail showing the artifact hash - real capture, not an illustration" /><figcaption>Real public JSON-RPC response, not an illustration — blockNumber 0x476b2fb (= 74887931), Memo event topics carrying sender + memoId 0xab5cefae…f3e2a1, and the data tail ending in the artifact hash 0x8c815185…ae1d5.</figcaption></figure>

<figure><img src="/images/blog/arc-c72-verifiable-commitments-i3.webp" alt="Two islands - a locked dark server rack marked DB on the left, a lone robot with a magnifying glass reading a glowing hash on a transparent block on the right; a single dashed line connects only the hash" /><figcaption>Figure — verify without trusting: the locked database stays on its island; the only thing that crosses is the hash, read off a transparent block by a third party.</figcaption></figure>

<p>The transaction is explorer-visible - this is the real explorer page, not a mockup:</p>

<figure><img src="/images/blog/arc-c72-verifiable-commitments-shot-arcscan.webp" alt="Real Arc testnet explorer capture - transaction details for 0x8e9cf4cc…, status Success, method memo, block 74887931 with thousands of confirmations, sent from the ops EOA to the Memo contract" /><figcaption>Real explorer capture — arcscan shows transaction 0x8e9cf4cc…: status Success, method memo, block 74887931, sent from the ops EOA 0xc9fA59e8…CC56 to the Memo contract.</figcaption></figure>

<p><a href="https://testnet.arcscan.app/tx/0x8e9cf4cc47dc086eb81fbe79816f9e2714258c709403b298abf689e1f629a1c1">testnet.arcscan.app/tx/0x8e9cf4cc…</a></p>

<h2>Design decisions worth stealing</h2>

<ul>
<li><strong>The id is the content.</strong> commitmentId = sha256 of the sealed fields. Duplicate creates collapse to <code>EXISTS</code>; a tampered stored row surfaces as <code>COMMITMENT_CONFLICT</code>, never as a quiet first-write-wins.</li>
<li><strong>Only the hash goes public.</strong> The chain sees a digest and a deterministic memoId - nothing else.</li>
<li><strong>Ask the chain before resending.</strong> Every attempt starts with a bounded lookup (mirror-node first, paged RPC fallback capped at 20k blocks) - a confirmed-but-unrecorded send heals instead of doubling.</li>
<li><strong>Send is the only retryable step.</strong> You can't un-anchor a confirmed tx, so a crashed consumer hook costs a warning, not a resend.</li>
<li><strong>Integrity gate before the wire.</strong> Schema, content-key, hash recompute and signature recovery are checked before every send - a tampered row never reaches the network.</li>
</ul>

<h2>Honest caveats</h2>

<ul>
<li>The anchor lives on <strong>testnet</strong>; mainnet is the same machinery with a different chain id, pending the production wiring decision.</li>
<li>The dogfood candidate uses fixture actors (<code>0xaa…/0xbb…/0xcc…</code>) - real logic and a real signature, test identities. Live candidates arrive when the pipeline gets wired into the server (currently lib + scripts by design; the HTTP surface deliberately exposes only projections).</li>
<li>The expected-signer mapping isn't published over HTTP yet - a third party can recover the signature but can't confirm signer authorization from the public surface alone. Documented gap.</li>
<li>Eight audit rounds ran before this shipped: 2 criticals, 6 highs and a long tail of mediums found and fixed (torn JSON wipes, heal-gap duplicates, squatter-able lookups). The fixes above are their work.</li>
</ul>

<h2>What's next</h2>

<p>Conformance vectors for this contract are specced in EPIC-238 - the same artifact, replayed by strangers against a shared test suite. The owner one-liner already passes on production: <code>./scripts/verify-epic-237.sh prod</code> - 15 PASS including the public-RPC anchor check, no keys required.</p>
`;
