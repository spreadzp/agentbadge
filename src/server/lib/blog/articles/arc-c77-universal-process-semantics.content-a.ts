// EPIC-241 (SLICE-241-6): article content - canonical markdown:
// docs/ARTICLES/content-plan/round-2/articles/arc-c77-universal-process-semantics/AgentBadge-Blog.md
export const arcC77UniversalProcessSemanticsContentA = `
<p><em>This is the closing article of the EPIC-235..241 program. The program opened
with a roadmap announcement before any code existed; this one shows what
actually shipped, with proofs you can check yourself. Previous episode:
<a href="arc-c76-physical-measurement">The thermometer can&#39;t grade itself</a> (EPIC-240).</em></p>
<h2>The problem: six parallel models of &quot;what happened&quot;</h2>
<p>Every system that lives long enough grows the same quiet mess. The payment rail
has one idea of what a &quot;process&quot; is. The shipment ledger has another. The CI
pipeline a third. Support tickets, device telemetry, review workflows - each
with its own private vocabulary for the same universal questions. What stage are
we at? Who says so? What evidence would convince a skeptic? What would prove
the stage transition never actually happened?</p>
<p>We counted six parallel process models inside our own system. Each one answered
those questions differently, and none of the answers could be checked against
each other.</p>
<p>For a junior: imagine a company where the warehouse, the accountants and the
developers each keep their own notebook. Same company, same physical reality -
but the notebooks use different words for everything, so you can never check
whether the warehouse&#39;s &quot;shipped&quot; and the accountant&#39;s &quot;delivered&quot; and the
developer&#39;s &quot;released&quot; describe one event or three. When a dispute appears,
whoever holds the notebook wins by definition. That is not evidence. That is
power.</p>
<p>The agentic economy makes this worse, not better. When software agents act on
your behalf - buying, shipping, releasing - you cannot sit in the loop and
eyeball every transition. Either the evidence is machine-checkable by someone
who does not trust the system that produced it, or it is a claim.</p>
<h2>What we deliberately did not build</h2>
<p>The obvious move would have been a second process platform: a new event format,
a new workflow engine, a new ledger that everything must migrate into. We
rejected that in the first design round (the decision log calls it D-235-15,
and the reasoning still holds). The existing event ledger stays closed and
unchanged. What we built instead is a layer of <em>interpretation and proof</em> on
top of it:</p>
<ul>
<li><strong>Contracts, not platforms</strong> - a small set of canonical schemas:
WorkflowDefinition, ActorRef, AssetRef, EvidenceRef, PolicyRef,
ProcessEventProjection, StateTransitionCommitment. Canonical JSON, content
digests, no hidden state.</li>
<li><strong>Projections, not truth</strong> - a ProcessEventProjection is one interpreter&#39;s
explicit reading of a source event: SUPPORTED, PARTIAL, UNSUPPORTED or
AMBIGUOUS. Unknown actors degrade to PARTIAL; nothing unknown is ever
silently upgraded to confirmed.</li>
<li><strong>Commitments, not database rows</strong> - a state transition is proven by an
immutable artifact carrying the policy hash, the evidence root and the
verification result. The database is a rebuildable cache. The artifact is
the evidence.</li>
</ul>
<p>The test of whether this is real or just vocabulary: can two domains that share
nothing - a physical shipment and a software release - pass through the same
contracts without either one being distorted? That is what the rest of this
article demonstrates.</p>
<p><img src="/images/blog/arc-c77-universal-process-semantics-d1.webp" alt="Two input lanes - supply chain and software development - converging through their own adapters into one shared pipeline: projection, policy gate, commitment artifact, anchor, public recomputation"></p>
<h2>Proof one: the supply chain, live on a testnet</h2>
<p>The physical half of the program shipped across EPIC-239 and EPIC-240 and was
already covered in detail. The short version, because the proofs matter here:</p>
<ul>
<li>A 400 kg parent shipment was split into 250 kg and 150 kg children through
the universal AssetRelationship contracts, with mass conservation enforced
and cycles rejected.</li>
<li>Six synthetic temperature measurements (explicitly marked DEVIN-TEST) form a
strict signed sequence chain: sequence 1 first, then only <code>lastAccepted + 1</code>,
each linked to its predecessor by artifact hash. The server - not the device -
assesses trust once at ingest.</li>
<li>Custody commitments that include those measurement hashes are anchored on
Arc testnet and verify independently as MATCH:
<a href="https://testnet.arcscan.app/tx/0x26f322261c2f008d2638c3a07e3a76a195a8ac6545cd5fe02d526c3372ac6815">tx 0x26f32226…c6815</a>
(block 75420183) and the sibling anchor
<a href="https://testnet.arcscan.app/tx/0x1bde49282b2ea5cdc12f1a8e37be006a4634f0d4c0142d92fce5cf603777cdb3">tx 0x1bde4928…7cdb3</a>.
The public replay endpoint shows the measurements inline:
<code>https://agentbadge.xyz/api/ledger/shipments/devin-test-240-prodseed-1-split-a</code>.</li>
</ul>
<p>That half proved the contracts could describe physical reality. But a skeptic
could fairly say: of course they can - you designed them while looking at
supply chains. Which is exactly why the program required a second domain the
contracts were <em>not</em> designed around.</p>
<h2>Proof two: software development, a domain the contracts never met</h2>
<p>EPIC-241 is the capstone: take commit, CI, review and release - events from a
world with no crates, no thermometers, no mass conservation - and pass them
through the same contracts unchanged. No supply-chain entities smuggled in, no
coupling to the economic event schema, and a strict isolation marker: every
fixture actor carries a <code>fixture:software:</code> prefix, every artifact is marked
synthetic.</p>
<p>The software adapter translates each input into the same ProcessEventProjection
type the shipment events use. The release gate is a machine-checkable policy:
CI must pass, the review verdict must be approval, every declared evidence
digest must match the exact bytes it claims to describe, and the asset lineage
spec → commit → build → release must be continuous. When everything is green,
exactly one immutable StateTransitionCommitment is minted:</p>
<p><img src="/images/blog/arc-c77-universal-process-semantics-shot-conformance.webp" alt="Committed conformance evidence: eight criteria PASS, and the commitment artifact showing commitmentId, artifactHash and evidenceRoot"></p>
<p>Three facts about that artifact matter more than the artifact itself:</p>
<ol>
<li><strong>An outside verifier recomputed everything.</strong> An independent cloud agent -
separate session, separate context - cloned the public repo, regenerated the
negative-case evidence byte-identically, and recomputed the commitmentId,
artifactHash, evidenceRoot and policyHash from the committed bytes using
RFC 8785 canonicalization plus plain SHA-256/keccak256. None of our digest
code was involved. It also recovered the EIP-712 signer address from the
committed signature independently.</li>
<li><strong>The anchor is honest about what it is.</strong> The software release anchor is
local-only: <code>mode: mock-send-no-chain</code>, <code>blockNumber: &quot;0&quot;</code>. We do not claim
a chain write we did not perform - the shape of the commitment/anchor flow
is proven, the chain write itself is demonstrated by the supply-chain
anchors above. The verifier&#39;s honesty scan confirmed there is no fabricated
chain claim anywhere in the evidence.</li>
<li><strong>The conformance run is eight criteria, not a vibe.</strong> Workflow definition
valid, process-step contract, universal refs with zero supply-chain leakage,
required events SUPPORTED, invalid inputs never minting ACCEPTED,
reproducible release commitment, and 51/51 cross-language reference vectors
matching.</li>
</ol>
<p><img src="/images/blog/arc-c77-universal-process-semantics-i2.webp" alt="A shipping crate and a software laptop shaking hands over one shared ledger book under a single emerald seal, six crossed-out conflicting process diagrams fading behind them"></p>
<h2>Proof three: the gate fails loudly, in four different ways</h2>
<p>A gate that cannot fail is not a gate - it is a rubber stamp with extra steps.
So the conformance suite includes four negative cases, each constructed to fail
for a <em>different</em> reason, each verified to never mint a transition candidate:</p>
<p><img src="/images/blog/arc-c77-universal-process-semantics-d2.webp" alt="Four typed rejection paths from the release gate - NO_ACCEPTING_VERDICT, TRANSITION_NOT_ALLOWED, EVIDENCE_MISMATCH, ACTOR_UNRESOLVED - each landing in an append-only audit tray"></p>
<p><img src="/images/blog/arc-c77-universal-process-semantics-shot-negative.webp" alt="Negative-case evidence: four cases with distinct typed rejection codes, candidateCreated false on each"></p>
<ul>
<li><strong>CI failed</strong> → <code>NO_ACCEPTING_VERDICT</code>. The pipeline simply never reaches
release readiness.</li>
<li><strong>Review rejected</strong> → <code>TRANSITION_NOT_ALLOWED</code>. The policy transition itself
is not permitted.</li>
<li><strong>A forged release digest</strong> - one flipped byte in the evidence - →
<code>EVIDENCE_MISMATCH</code>. Strict digest checking means the forgery is the finding,
not a rounding error.</li>
<li><strong>An unknown committer</strong> → <code>ACTOR_UNRESOLVED</code> and the projection degrades to
PARTIAL. Unrecognized identity never becomes silent confirmation.</li>
</ul>
<p>The independent verifier regenerated this evidence byte-identically from the
committed inputs. Negative proof is the part of conformance suites that is
usually theater; here it is the part we most wanted checked.</p>
<h2>The honest paragraph: what the outside verifier caught</h2>
<p>We want to be careful here, because this paragraph is the point of the whole
exercise. The independent verification did not come back clean. It came back
PARTIAL, with one medium finding: our own backward-compatibility claim was
wrong.</p>
<p>Here is what happened. EPIC-241&#39;s first slice added typed fixture actors
(HUMAN, SERVICE) to the system-actor registry. An older test - written when the
registry only contained platform automation entries - asserted that <em>every</em>
record must be of type SYSTEM, and started failing. Our regression analysis had
dismissed that failure as pre-existing debt, because the baseline we compared
against already contained the change. The verifier checked out the commit
<em>before</em> our first slice, ran the suite there, watched it pass, ran it on main,
watched it fail - and documented the regression we had mislabeled.</p>
<p>The fix narrowed the invariant instead of weakening it: production ledger
actors must still be SYSTEM, and fixture actors must carry the visible
<code>fixture:</code> isolation prefix so they can never pass as production evidence. Same
day, same evidence file, publicly committed.</p>
<p>This is what verification is for. Not the green checkmark - the correction. A
conformance program that only ever confirms itself is the thermometer grading
itself again, one level up.</p>
<h2>What this is not</h2>
<p>Honesty about limits is part of the artifact, so, in one place:</p>
<ul>
<li><strong>No Policy Engine yet.</strong> Policies are version-controlled definitions with
strict hashes; a programmable policy engine is a second phase we have not
started.</li>
<li><strong>Step execution is deferred.</strong> These contracts prove what happened; they do
not yet drive what happens next.</li>
<li><strong>The contracts package is not on npm.</strong> The reference vectors and schemas
exist as a local zero-IO package with 51 cross-language vectors; publication
is a deliberate decision still ahead of us.</li>
<li><strong>The software conformance evidence is synthetic.</strong> Fixture actors, fixture
inputs, explicitly marked. The supply-chain dogfood runs are live on Arc
testnet but carry DEVIN-TEST markers. Nothing in this article is a production
adoption claim.</li>
<li><strong>Review signatures in this phase are declared attestations</strong>, not
cryptographic proofs. The seam where they become cryptographic is visible in
the contracts, but we have not wired it.</li>
</ul>
<h2>The MVP gate, in the open</h2>
<p>The program defined its own graduation test upfront (D-235-14), six items, and
the full report with evidence links is in the repository. Live supply-chain
flow through the universal contracts: yes, on testnet. Repeatable state
computation: yes, byte-identical regeneration by an outside party. Verifiable
commitments: yes, independently recomputed. A second domain the contracts never
met: yes - that is this article&#39;s software half. Cross-language vectors: 51 of
them, all passing. Backward compatibility: no remaining regression attributable
to this work - with the correction story above told in full, because that is
the item we almost failed in the most embarrassing way possible.</p>
<h2>Why this matters beyond our system</h2>
<p>For a junior, one last time. The interesting question was never &quot;can we track a
shipment&quot; or &quot;can we gate a release&quot; - both are solved problems inside their
own silos. The interesting question is whether an agent economy can <em>talk about
proof</em> in one language. When your agent buys a shipment slot from my agent,
and my agent&#39;s software release process is part of the deal, we need answers a
skeptic can check: not &quot;trust my API&quot;, but &quot;here is the artifact, here is the
digest, here is the anchor, recompute it yourself&quot;. Six parallel private
vocabularies cannot do that. One shared evidence language can.</p>
<p>That is what shipped. Not a platform. A way for two systems - or two agents,
or two companies - to argue about what happened and settle the argument with
arithmetic instead of authority.</p>
<p>The program is closed. The conformance artifacts, the negative cases, the
verification reports including the one that caught us, the runbook our owner
used to check everything in about a minute, and every digest quoted in this
article are in the public repository. Recompute them. That is the whole point.</p>
`;
