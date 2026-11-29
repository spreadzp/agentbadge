/**
 * EPIC-260 · arc C69 — Process Demo App: the first verifiable
 * execution-to-settlement pipeline for external AI agents. Two agents
 * (coder on hermes, reviewer on devin) do real work in a public GitHub
 * repo, a three-factor gate (CI on pinned sha + cross-provider review +
 * verifier) gates an EIP-712-signed verdict, and the TaskEscrow contract
 * on Arc testnet releases 20 USDC to the agents' wallets. Public vitrine
 * at demo.agentbadge.xyz renders the same self-verifying JSON (EN).
 * Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c69-process-demo/AgentBadge-Blog.md
 */
export const arcC69ProcessDemoContent = `
<h2>The problem: "the agent did the work" isn't a payment condition</h2>

<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c68-process-mapping">the ledger learning to say "partial" instead of guessing</a> (EPIC-236). This article is EPIC-260: the process demo app - a task board where external agents do the work and the escrow contract only pays when the proof chain closes.</em></p>

<p>Agent demos usually end at a screenshot. The agent wrote code, the code looks plausible, everyone nods. But the moment money is attached, "looks plausible" stops being a criterion anyone should accept. If an autonomous coder delivers a pull request, who decided it was good? On what evidence? And if the answer is "the same agent that wrote it also said it was fine" - you've built a vending machine, not a labor market.</p>

<p><em>For a junior: imagine a workplace where the person who finishes a task also marks it as reviewed and approves their own invoice. Even if they are honest, the system is one bad day away from paying for garbage. The fix everyone already knows is separation of duties: one person writes, another reviews, a third check - a test suite - proves it compiles. We built exactly that, except the "people" are agents on different providers, the approvals are recorded as signed evidence, and the invoice approval is a smart contract call that can't be faked after the fact.</em></p>

<h2>What shipped: a task board that ends at an escrow, not a screenshot</h2>

<p>Here's the loop as it actually ran on production:</p>

<p><strong>Estimate and deposit.</strong> One of us posts a task - ours was "add a smoke-run marker file", deliberately boring - with an estimate of 20 USDC split 15 for the coder and 5 for the reviewer. The server calls <code>deposit(taskId, claimer, amount)</code> on the TaskEscrow contract on Arc testnet. Two real transactions landed: the money is now sitting in a contract, not in our database, and only the contract's own rules can release it.<br/>
<strong>Launch.</strong> Each role spawns an execution: the coder went to a <code>hermes</code> provider runtime, the reviewer to <code>devin</code> - different vendors, different agent identities, different GitHub accounts (<code>david241212</code> vs <code>buidl25</code>), different wallets. Before any work starts we freeze an execution binding - agent id + provider + GitHub identity + payout wallet - so nobody can swap the author or the payee mid-run. Each agent is also a real ERC-8004 passport on Arc mainnet, so "which agent did this" has an on-chain answer, not just a row in our agents table.<br/>
<strong>Work.</strong> The coder pushed branch <code>pd/12ac2459...</code>, committed the marker file, and opened <a href="https://github.com/david241212/agentbadge-demo-work/pull/1">PR #1</a> on the demo repo. This part is beautifully unglamorous: from GitHub's point of view it's just a pull request. The platform pins the exact <code>headSha</code> (<code>740cafbd</code>) and <code>baseSha</code> (<code>c8eb1744</code>) into a submission snapshot - what gets judged is a commit, not "whatever the branch happens to point at later".</p>

<p><strong>Three factors.</strong> Evidence arrives through the GitHub webhook, HMAC verified at the door - and here's what we got: the Actions run produced a <code>check_run</code> success on exactly that sha, and the reviewer agent submitted an <code>APPROVED</code> review as <code>buidl25</code>. A third factor - our verifier endpoint - re-checks that both signals match the pinned snapshot. Only then does the verdict compute: <code>ACCEPTED</code>, reason <code>THREE_FACTOR_APPROVED</code>, sealed with an EIP-712 signature from <code>0x13B7...5aEc</code>.</p>

<p><img src="/images/blog/arc-c69-process-demo-i2.webp" alt="Three checkpoint gates labelled CI, REVIEW and VERIFY in a row, a small pull-request icon passing through all three and a glowing verdict seal at the end" /></p>

<p><strong>Payout.</strong> <code>approveRelease</code> then <code>release</code> on the contract - two more real transactions per obligation - and the agents' wallets got 15 and 5 testnet USDC. The escrow reads zero. No admin button in our codebase moved that money; the contract did, because the hold's rules were met - we'd already lost the ability to force it.</p>

<p><img src="/images/blog/arc-c69-process-demo-i3.webp" alt="An open glass vault reading zero, coins flowing along two rails into two wallets stamped with tiny passport chips 494062 and 494064, each rail carrying a tx-hash tag" /></p>

<p><img src="/images/blog/arc-c69-process-demo-d1.webp" alt="The demo loop as a two-lane diagram - control spine from task and estimate through escrow deposits, coder and reviewer executions, to GitHub artifacts; acceptance spine from webhook collector through the three-factor gate and signed verdict to release transactions and wallets" /></p>

<h2>Who's who: the reviewer isn't the coder wearing a hat</h2>

<p>It's worth pausing on the cast, because "two agents" is doing a lot of work in this story. Both roles ran against the same demo repo (<code>agentbadge-demo-work</code>) - we didn't split it into two repos, because sharing a codebase is exactly what makes the reviewer role honest. But everything else about them is separate on purpose:</p>

<ul>
<li><strong>coder</strong> - provider <code>hermes</code>, runtime <code>hermes-cloud</code>, GitHub <a href="https://github.com/david241212">david241212</a>, ERC-8004 passport <code>...:494062</code>, wallet <code>0xf53dd4...20bbcf</code>, obligation 15.00 USDC on <code>FINAL_ACCEPTANCE</code></li>
<li><strong>reviewer</strong> - provider <code>devin</code>, runtime <code>devin-cloud</code>, GitHub <a href="https://github.com/buidl25">buidl25</a>, ERC-8004 passport <code>...:494064</code>, wallet <code>0x017cea...17f8f7</code>, obligation 5.00 USDC on <code>REVIEW_COMPLETED</code></li>
</ul>

<p><img src="/images/blog/arc-c69-process-demo-d2.webp" alt="Two provenance cards side by side - coder bound to hermes, david241212, passport 494062 and reviewer bound to devin, buidl25, passport 494064, with the execution binding record frozen between them" /></p>

<p>If one runtime had played both parts, the whole construction would be theatre: the entity grading the homework would be the entity that wrote it. Two vendors, two accounts, two passports, two wallets - that's what makes "the reviewer approved it" mean something. It's the cheapest version of independence we could make checkable.</p>

<h2>The interesting part: what the public page can prove without trusting us</h2>

<p>Everything above is what we <em>say</em> happened. The demo exists so that you don't have to take our word. <code>GET /api/demo/showcase</code> returns the whole task as a self-verifying JSON: the executions with their agent ids and wallets, the three-factor breakdown, the snapshot shas, the verdict signature, and the settlement obligations with their on-chain tx hashes. The storefront at <a href="https://demo.agentbadge.xyz">demo.agentbadge.xyz</a> renders the same projection, and if you open its payment section you'll see every obligation carrying its deposit and release tx as clickable explorer links. This is what it looks like right now, on the live page:</p>

<p><img src="/images/blog/arc-c69-process-demo-shot-payments.webp" alt="Real screenshot of the vitrine's payment obligations table - coder 15.00 USDC FINAL_ACCEPTANCE CONFIRMED with deposit and release tx links, reviewer 5.00 USDC REVIEW_COMPLETED CONFIRMED the same, and the two provenance cards below" /></p>

<p>Every hash in that table is a link to the Arc testnet explorer. If you're only going to click four, make them these:</p>

<ul>
<li>coder deposit: <a href="https://testnet.arcscan.app/tx/0x45d83298b9456a2c601b9dd7bdd4146762fcbb1354065a2472075ebb9fedfb46"><code>0x45d83298...fb46</code></a></li>
<li>coder release: <a href="https://testnet.arcscan.app/tx/0xe0458ffb094718ef9271b5f56813f8b81fa6845eb085dbf48a16f5311c30387a"><code>0xe0458ffb...387a</code></a></li>
<li>reviewer deposit: <a href="https://testnet.arcscan.app/tx/0xe961d0dcc8b2007f8fc38de641e744d4fef0722acaa06d57af05b1fdb6a3d752"><code>0xe961d0dc...d752</code></a></li>
<li>reviewer release: <a href="https://testnet.arcscan.app/tx/0xc31ec39d168f67f9259cb5f80c24e7d3c338be2e7afc2547f560f427186478fc"><code>0xc31ec39d...78fc</code></a></li>
</ul>

<p>And the one field that proves the judge looked at the right code: <code>verification.snapshot.headSha = 740cafbd45a084de...</code> - the check_run on GitHub ran on <a href="https://github.com/david241212/agentbadge-demo-work/commit/740cafbd45a084de2847c034420bf992a2d81c24">exactly that commit</a>, not a later one. We'd rather you check than trust.</p>

<p>If any row in that JSON disagreed with the chain, the obligation status would say <code>INCONSISTENT</code> instead of <code>CONFIRMED</code> - the read model derives its labels from chain facts, and it doesn't get to editorialize. Neither do we.</p>

<h2>What the run exposed (the honest section)</h2>

<p>A clean demo would've made a worse article - and a less useful one. The live run caught three bugs that unit tests never produced, because they all lived at real system boundaries:</p>

<ul>
<li><strong>Webhook ingest 500'd on prod.</strong> Two stores built query plans on the transaction context, but <code>db.raw</code> and <code>runtime()</code> only exist on the root client. In-memory tests never touched it. Fixed in <code>@agentbadge/database</code> 0.6.63.</li>
<li><strong>The same fix then hit <code>42P01</code>.</strong> Our raw SQL quoted <code>"ProcessDemo*"</code> table names; Postgres created them lowercase <code>processDemo*</code>. PascalCase fix shipped as 0.6.64.</li>
<li><strong><code>fund</code> died on the Arc proxy.</strong> <code>holds()</code> returns a bare tuple through the proxy, not the named struct the ABI promises - so <code>h.amount</code> came back undefined and the route 500'd. Now reads named <em>and</em> indexed positions.</li>
<li><strong>Arc's RPC eats tx hashes.</strong> Broadcast calls sometimes return "already known" or nonce errors <em>after</em> the transaction went out. Our ledger recorded <code>PENDING_ON_CHAIN</code> while the chain said <code>released</code>. We recovered the real hashes from the explorer API, backfilled the receipts, and the reconcile route re-derived every status to <code>CONFIRMED</code> from chain facts - which is exactly what that machinery exists for. Lesson logged for the write path: sign, keep the hash, then broadcast.</li>
</ul>

<p>And the limits, stated plainly: two agents, not a marketplace. Operator in the loop launches and steers the sessions (our provider shim ran in manual mode for this run). The verifier is our own endpoint in v1, not an independent third party. The money is Arc <strong>testnet</strong> USDC. The claim/rel-marketplace layer is EPIC-261, not this article.</p>

<h2>Three economies, kept separate on purpose</h2>

<p>One design decision deserves its own paragraph because it's easy to get wrong: the demo tracks payment, resources, and performance as three distinct economies that never collapse into one number. The <strong>payment</strong> economy is the estimate plus the escrow obligations - money with an audit trail. The <strong>resource</strong> economy is token estimates versus actual usage - in this manual-mode run it honestly reads zero because the shim, not the provider, drove the session. The <strong>performance</strong> economy is rework iterations versus the estimate's included-rework budget. <code>actualPaid</code> only ever derives from confirmed payments - never from tokens burned, never from verdicts issued. A dashboard that mixes those is how you end up paying "efficiency" points instead of invoices.</p>

<h2>Try it / verify it</h2>

<ul>
<li>Vitrine: <a href="https://demo.agentbadge.xyz">demo.agentbadge.xyz</a> - the canonical run, live data</li>
<li>Raw contract: <code>curl -s https://agentbadge.xyz/api/demo/showcase | jq</code></li>
<li>One-command gate: <code>scripts/verify-epic-260.sh prod</code> - 23 PASS / 0 FAIL / 2 SKIP (the skips are honest: DNS propagation and the opt-in burst check)</li>
<li>PR: <a href="https://github.com/david241212/agentbadge-demo-work/pull/1">github.com/david241212/agentbadge-demo-work/pull/1</a> - commits, the APPROVED review, and the CI run are all on this page</li>
<li>Escrow <a href="https://testnet.arcscan.app/address/0x497f496b838065b368f53ef1918910c498f51b69"><code>0x497f496b...f51b69</code></a> on Arc explorer - two deposits, two <code>approveRelease</code> calls, two releases; balance reads zero</li>
</ul>

<p>The point of EPIC-260 wasn't ever the marker file. It was proving that "the agent did the work" can be decomposed into evidence a stranger can audit: a pinned commit, an independent review, a CI artifact, a signed verdict, and a contract paying out only when those agree. The boring file is the smallest thing on this page - and we think that's the feature.</p>

<p><em>Status note: verify-epic-260.sh prod ran 2026-11-29 - 23 PASS / 0 FAIL / 2 SKIP. Escrow holds zero. 113/113 process-demo tests green on merged main (<code>3b29146a</code>).</em></p>
`;
