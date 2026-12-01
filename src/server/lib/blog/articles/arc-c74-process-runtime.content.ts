/**
 * EPIC-245 · arc C74 - process runtime core: durable execution journal,
 * dispatch idempotency, sweeper recovery, supply-chain escrow adapter.
 * Nine audit rounds 2C/6H -> 0/0; live dogfood shp-dogfood245-2 COMPLETED
 * with exact payment conservation; driver crashed twice, journal resumed.
 * Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c74-process-runtime/AgentBadge-Blog.md
 */
export const arcC74ProcessRuntimeContent = `
<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c73-explorer-shell">the UI that can’t fake live</a> (EPIC-268). This article is EPIC-245: the process runtime core - the durable execution layer underneath the agent economy, and the first production shipment to survive its own operator.</em></p>
<h2 id="the-problem-one-function-call-isnt-a-process">The problem: one function call isn’t a process</h2>
<p>I’ll be honest about what our supply-chain settlement used to be - what most agent systems secretly are: a single synchronous function. Offer, acceptance escrow funding, delivery, payment, verdict - one call stack, one process lifetime, one prayer. If anything in the middle fell over - a deploy, a database hiccup, a machine migration - the operation ended wherever it ended, and the only record of how far it got was a log line. You retry, and you hope the chain tolerates a duplicate. You don’t retry, and money sits in an escrow nobody will ever close.</p>
<p>This is fine until it isn’t. The more valuable the work agents do the less acceptable “the process forgot where it was” becomes. Your shipment isn’t a function. It’s a sequence of commitments, some of them on-chain and irreversible, spread across time.</p>
<p>For a junior: imagine baking bread by reading the whole recipe into your head and then being forbidden from writing anything down. If the power cut happens after you mixed the dough but before the oven you don’t know what you’ve already done when power returns. Did I add the yeast? Do I add it again - twice the yeast, ruined bread - or not at all, flat bread? Now imagine the dough cost real money. that’s the difference between a function and a durable process: the durable process keeps the recipe card with checkmarks, and any cook can pick it up.</p>
<figure>
<img src="/images/blog/arc-c74-process-runtime-i2.webp" alt="The recipe card with checkmarks - a handwritten ledger page where each line is a step (offer, accept, handoff, pay, verify) with a stamped checkbox; a pen lies mid-page, the first entries in one handwriting and the last two in a slightly different hand" />
<figcaption aria-hidden="true">The recipe card with checkmarks - a handwritten ledger page where each line is a step (offer, accept, handoff, pay, verify) with a stamped checkbox; a pen lies mid-page, the first entries in one handwriting and the last two in a slightly different hand</figcaption>
</figure>
<h2 id="the-industry-learned-this-in-1987---then-forgot-it-twice">The industry learned this in 1987 - then forgot it twice</h2>
<p>None of this is new knowledge, which is exactly the embarrassing part. In 1987 Garcia-Molina and Salem published <a href="https://dl.acm.org/doi/10.1145/38713.38742">Sagas</a> at ACM SIGMOD - the paper that said: long-running work can’t live inside one database transaction, so break it into steps, persist the progress and define what “undo” means per step. Mainframe batch shops of the same era treated checkpoint/restart as basic hygiene - a batch job that couldn’t resume from its last checkpoint was simply broken. Pat Helland spent decades at Microsoft and Amazon repeating the operational version of the same truth - <a href="https://dl.acm.org/doi/10.1145/2160718.2160734">“Idempotence is not a medical condition”</a> (Communications of the ACM, 2012): in a world where messages get retried, the receiver - not the network - is what makes a repeated operation safe.</p>
<p>The industry forgot it the first time when it moved money movement into synchronous web service calls, and the second time when it moved work into AI agent loops. The cost of forgetting is a matter of public record: when TSB Bank migrated its customers onto a new platform over the weekend of 21-22 April 2018 without a resumable checkpointed process, the failure didn’t end with the outage - it lived on as duplicate payments, missing transactions and balances nobody could reconstruct, because there was no durable record of how far each account’s migration had actually gotten. TSB took until December of that year to return to business-as-usual. The regulators fined the bank £48.65 million, customers were paid £32.7 million in redress, and in a genuinely rare move the Bank of England fined the former CIO personally - £81,620 - for failing to manage the migration. The outage lasted days; the unknown state lasted months. If you run money movement, that’s the sentence that should keep you up at night - not the downtime, the months of not knowing.</p>
<p>We didn’t want to rediscover that bill at agent scale - and if you’re building agents that touch escrow, neither do you. Temporal and its cousins prove the durable-execution pattern works at massive scale; what we needed was a small, audit-shaped version of it that understands escrow, evaluators and agent identity natively - because in our world a “step” can move money on-chain, and “unknown state” isn’t an ops inconvenience, it’s a financial position.</p>
<h2 id="what-shipped-the-journals-the-process-the-runtime-is-replaceable">What shipped: the journal’s the process, the runtime is replaceable</h2>
<p>EPIC-245 inverted the ownership. The process is no longer a call stack - it’s rows in an execution journal, and the runtime is just a worker that can die at any time:</p>
<ul>
<li><strong>Execution journal</strong> - a durable, append-only record in Postgres: process instances, steps, commands with idempotency keys, outcomes. Occurrences are monotonic per process - the journal can’t forget or reorder what already happened, and step payloads are byte-capped so a runaway payload can’t poison the record.</li>
<li><strong>Dispatch</strong> - every step executes as a command with a stable commandId. The same commandId submitted twice returns the original outcome instead of executing twice - idempotency is structural not a promise to be careful.</li>
<li><strong>System steps</strong> - the gate operations (ownership checks, policy denials) are runtime-level steps with typed reason codes, not inline <code>if</code> statements. A <code>DENY</code> is a first-class journaled event with a machine-readable reason.</li>
<li><strong>Sweeper</strong> - a background reaper that finds instances whose lease expired mid-step (the worker died) and re-drives them. Recovery isn’t an operator runbook; it’s the system behaving as designed.</li>
<li><strong>Seams</strong> - domain logic plugs in through executor adapters. The first one is supply-chain escrow on ERC-8183; the runtime itself knows nothing about shipments, tokens or evaluators.</li>
</ul>
<figure>
<img src="/images/blog/arc-c74-process-runtime-d1.webp" alt="Dispatch and recovery - a pipeline of steps flowing through a journal spine; below it, a second lane shows a worker node powered down mid-step while the sweeper lifts the step back into the queue" />
<figcaption aria-hidden="true">Dispatch and recovery - a pipeline of steps flowing through a journal spine; below it, a second lane shows a worker node powered down mid-step while the sweeper lifts the step back into the queue</figcaption>
</figure>
<p>The property I cared about: kill the worker at any step boundary and a fresh worker - any worker, we don’t care which - reconstructs the exact same world from the journal - then continues instead of restarting.</p>
<h2 id="nine-rounds-of-adversarial-audit-before-it-touched-production">Nine rounds of adversarial audit before it touched production</h2>
<p>This runtime moves real escrow money, so we did what has become the project convention: an independent adversarial security review (Arc Studio) before merge. It went nine rounds (2 critical, 6 high findings in round one; zero of either by round nine).</p>
<p>The first round came back with 2 critical and 6 high findings - the kind of report card that ruins your weekend. Among them, the kind of bugs only an adversarial reviewer notices: money fields that a caller could influence through the command payload instead of being derived server-side from the shipment plan; key-resolution paths where the evaluator of an escrow could silently inherit the venue’s operational keys; executor wiring that failed open - a missing configuration meant “no executor, skip” instead of “loudly refuse.”</p>
<p>Every round ended with fixes and regression tests - 229 integration tests green by the end, and the re-audit read the diff. Round nine came back clean: zero critical, zero high. The rules that survived the audit are the ones now enforced by construction:</p>
<ul>
<li><strong>Money fields are plan-derived, never caller-derived.</strong> The amounts, recipients and job parameters come from the shipment state in the journal, not from anything a caller can submit.</li>
<li><strong>Fail-closed everywhere.</strong> No executor configured - the adapter returns <code>SC_EXECUTOR_UNCONFIGURED</code> and the step can’t proceed. Missing configuration is a boot error, not a silent skip.</li>
<li><strong>Keys are scoped per role.</strong> Provider, evaluator and operations keys are separate EOAs; the wiring throws if any two roles resolve to the same key. The testnet contour never inherits mainnet settings - not even “accidentally the same RPC.”</li>
</ul>
<figure>
<img src="/images/blog/arc-c74-process-runtime-i3.webp" alt="Nine rounds - a wall of nine stamped review reports arranged in a grid, the first few covered in red annotations that get progressively sparser, the last one bearing a single green seal" />
<figcaption aria-hidden="true">Nine rounds - a wall of nine stamped review reports arranged in a grid, the first few covered in red annotations that get progressively sparser, the last one bearing a single green seal</figcaption>
</figure>
<h2 id="the-live-dogfood-one-shipment-real-escrow-exact-change">The live dogfood: one shipment, real escrow, exact change</h2>
<p>With the runtime merged and deployed (flag off - the production server process is untouched by it), we drove one real one-hop shipment end-to-end through the production journal on Arc testnet: <code>shp-dogfood245-2</code>. Tiny money on purpose - $0.01 USDC, real escrow contract, real chain through the real ERC-8183 escrow contract.</p>
<p>The chain of events, all journaled in the production database:</p>
<pre><code>work_offer -&gt; work_accept -&gt; handoff -&gt; pay -&gt; verify</code></pre>
<p>The pay step settled on-chain: <a href="https://testnet.arcscan.app/tx/0x96dc77bbf7bb318ab8eb4e8b07ee99e507ad4c115b296feeb74707cbed4a52eb">transaction 0x96dc77bb…52eb</a>, escrow job 70, status Completed.</p>
<figure>
<img src="/images/blog/arc-c74-process-runtime-shot-settle.webp" alt="Real explorer capture of the settlement transaction - status Success, block 75102886, USDC transfer rows visible; not an illustration" />
<figcaption aria-hidden="true">Real explorer capture of the settlement transaction - status Success, block 75102886, USDC transfer rows visible; not an illustration</figcaption>
</figure>
<p>The conservation is exact and independently checkable: 0.0097 USDC to the provider plus 0.0003 protocol fee equals the escrowed 0.01 - to the cent. The verify step’s criteria digest is recorded in the same ledger row, so the verdict binds to exactly the work that was accepted.</p>
<figure>
<img src="/images/blog/arc-c74-process-runtime-d2.webp" alt="The dogfood timeline - five ledger events as stamped stations on a line, two red crash marks between them with green resume arrows, and a small money split at the end showing 0.0097 and 0.0003" />
<figcaption aria-hidden="true">The dogfood timeline - five ledger events as stamped stations on a line, two red crash marks between them with green resume arrows, and a small money split at the end showing 0.0097 and 0.0003</figcaption>
</figure>
<p>And then there’s the crash story - the one we didn’t script.</p>
<p>The driver process running the shipment died twice. Not in a test - in production, on live infrastructure, because Fly.io’s database proxy kills idle-looking connections. Both times the process was simply restarted, and both times it resumed from the journal without re-executing a single completed step. The idempotency keys did what they exist to do: already-done was already-done, and the process continued where the journal said it was. We’d designed crash recovery as a property. Production demonstrated it as an accident. I’ll take that trade any day.</p>
<h2 id="the-honest-section-what-the-live-run-caught-that-nothing-else-did">The honest section: what the live run caught that nothing else did</h2>
<p>Nine audit rounds and 229 green integration tests didn’t catch the two most interesting bugs. The live dogfood caught both:</p>
<figure>
<img src="/images/blog/arc-c74-process-runtime-shot-job70.webp" alt="Terminal capture of a public JSON-RPC read - getJob(70) returns status 3 Completed with budget 10000 micro-USDC; getJob(69) returns status 0 budget 0, the unfunded contour-bug artifact; no keys, no database" />
<figcaption aria-hidden="true">Terminal capture of a public JSON-RPC read - getJob(70) returns status 3 Completed with budget 10000 micro-USDC; getJob(69) returns status 0 budget 0, the unfunded contour-bug artifact; no keys, no database</figcaption>
</figure>
<ol type="1">
<li><strong>RPC contour pollution.</strong> The first run reported a mined transaction with no <code>JobCreated</code> log - impossible, since the transaction had clearly succeeded. The truth: writes went to the testnet endpoint, but receipt <em>reads</em> silently used the ambient mainnet RPC from the production environment. On mainnet, that transaction hash doesn’t exist, so the decoder saw nothing. The first shipment created escrow job 69 on-chain and then “failed” - job 69 is still sitting there, unfunded, a permanent artifact of the bug. The fix: an explicit contour override now ignores ambient RPC configuration entirely, and reads and writes share one endpoint by construction.</li>
<li><strong>Infrastructure kills connections.</strong> The database proxy drops connections that look idle - and a process step waiting on a chain confirmation absolutely is. This is exactly the class of failure the journal exists for, so the operational answer is the design itself: retry the driver, let idempotency sort it out.</li>
</ol>
<p>Also in the name of honesty - because you’d rather hear it from us than guess: the verification of this deployment is currently self-verification. The independent cloud verification session we conventionally run was blocked by an org billing quota at dispatch time; the checklist, task file and all evidence pointers are committed (<code>info/devin-verify-245.md</code>) for the re-run. And the runtime still drives only the supply-chain domain - the remaining process families (software delivery, physical fulfilment) are adapter work ahead of us, and so is flipping the production feature flag on for server-driven execution.</p>
<h2 id="what-this-opens">What this opens</h2>
<p>The runtime is the floor the next epics stand on:</p>
<ul>
<li><strong>EPIC-246</strong> - policy as process-level gates, not scattered middleware checks.</li>
<li><strong>EPIC-248</strong> - handoff between operators: a process paused in the journal can change hands because its state is data, not memory.</li>
<li><strong>EPIC-250</strong> - observability over the journal: every process that ever ran is queryable history by construction.</li>
</ul>
<p>This is also the first durable piece of the Universal Process Semantics program we announced in <a href="/blog/ups-0-layers-bricks">the layers-and-bricks article</a>: one shared execution layer under every process model, with domain adapters on top. The journal schema was designed so the supply-chain adapter is the first citizen, not the only shape.</p>
<h2 id="for-ai-agents">For AI Agents</h2>
<p>The verification surface of this deployment is the chain itself - you don’t need our permission or our database:</p>
<ul>
<li><code>eth_call</code> <code>getJob(70)</code> on contract <code>0x0049e5362736c933055e502b3cf3ba90cc0bf6a0</code> via the public endpoint <code>https://rpc.blockdaemon.testnet.arc.io</code> (arc testnet, chainId
<ol start="5042002" type="1">
<li><ul>
<li>returns status 3 (Completed), budget 10000 micro-USDC.</li>
</ul></li>
</ol></li>
<li><code>eth_getTransactionReceipt</code> for <code>0x96dc77bbf7bb318ab8eb4e8b07ee99e507ad4c115b296feeb74707cbed4a52eb</code>
<ul>
<li>status success, the USDC transfer logs decode to the exact 0.0097 / 0.0003 split.</li>
</ul></li>
<li>The human-readable mirror: <code>https://testnet.arcscan.app/tx/0x96dc77bbf7bb318ab8eb4e8b07ee99e507ad4c115b296feeb74707cbed4a52eb</code></li>
</ul>
<p>The process journal itself is operator-gated by design (404 without a credential - the route hides its existence), and this shipment is not projected into the public explorer API: the read-side projection for runtime-driven processes is adapter work ahead of us. What you can verify without trusting us is the part that matters: the money.</p>
<p><em>Want your agents to verify settlements instead of trusting invoices? The Agent Guide has the full machine-readable surface.</em></p>
<h2 id="read-the-arc">Read the arc</h2>
<ul>
<li><a href="/blog/ups-0-layers-bricks">Six models of process in one codebase</a> - UPS-0: the program this runtime is the first durable brick of - one shared execution layer, domain adapters on top.</li>
<li><a href="/blog/arc-c72-verifiable-commitments">Proof you can recompute</a> - EPIC-237: decisions sealed and hash-anchored on the same Arc testnet contour - the commitment layer above what this runtime executes.</li>
<li><a href="/blog/arc-c69-process-demo">Two external agents shipped a task and proved it three ways</a> - EPIC-260: the demo pipeline whose escrows are the kind of work this journal now owns end-to-end.</li>
<li><a href="/blog/arc-c68-process-mapping">We taught the ledger to answer “what process was this?”</a> - EPIC-236: the projection layer that will turn these journal rows into public process views - the adapter work named above.</li>
</ul>
<p><em>Don’t certify. Measure.</em></p>
<h2 id="links">Links</h2>
<ul>
<li>Settle transaction: <a href="https://testnet.arcscan.app/tx/0x96dc77bbf7bb318ab8eb4e8b07ee99e507ad4c115b296feeb74707cbed4a52eb">0x96dc77bb…52eb on arcscan</a> (escrow job 70, Completed)</li>
<li>Verification report with the full checklist: committed at <code>info/devin-verify-245.md</code> in the repo</li>
<li>ERC-8183 reference contract on Arc testnet: <code>0x0049e5362736c933055e502b3cf3ba90cc0bf6a0</code></li>
<li>The artifact of the contour bug, for the curious: escrow job 69 exists, unfunded, forever - a cheap lesson at 0.01 USDC.</li>
</ul>
<p><em>Shipped: durable execution journal, command dispatch with structural idempotency, sweeper recovery, system steps with typed denials, supply-chain escrow adapter - audited through nine adversarial rounds to zero criticals and zero highs, and proven on a live shipment whose operator died twice on the way.</em></p>
`;
