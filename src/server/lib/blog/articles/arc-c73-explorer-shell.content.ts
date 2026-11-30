/**
 * EPIC-268 · arc C73 - Explorer Shell & Map Runtime: read-only Next.js
 * surface over the explorer.v1 contract. Honesty as invariant: axes
 * recompute per poll (UNKNOWN/MIXED legal states), fixture marking is
 * adapter-derived, refusal is a screen. Audit found 3 highs in the
 * honesty layer itself; owner-verify caught a static-baked error page;
 * article screenshots caught a silently empty canvas. 55/0/0 (EN).
 * Canonical markdown: docs/ARTICLES/content-plan/round-2/articles/arc-c73-explorer-shell/AgentBadge-Blog.md
 */
export const arcC73ExplorerShellContent = `
<h2>The problem: dashboards draw confidence, not data</h2>

<p><em>This is part of the Arc campaign series. Previous published episode: <a href="/blog/arc-c72-verifiable-commitments">proof you can recompute</a> (EPIC-237). This article is EPIC-268: the explorer shell and map runtime - one presentation layer for every world, built so it cannot bluff.</em></p>

<p>Every observability tool has the same quiet failure mode: when the data stops, the UI keeps its last confident face. Green stays green. "Live" stays printed. The screen doesn't lie on purpose - it just was never given a legal way to say "I don't know," so it says whatever it last knew.</p>

<p>We noticed the risk while building the window for our own agent economy. EPIC-267 gave us the contract: worlds, maps, processes, typed trust metadata, pinned snapshots. But a contract only limits what the API says. Nothing in it stops the surface on top from rendering <code>LIVE</code> over an empty response.</p>

<p><em>For a junior: think of an aquarium vs a painting of an aquarium. A painting always shows fish. An aquarium with a broken pump shows the truth - murky water - and the honest thing is to put a sign on the glass saying "pump broken," not to keep pointing at the painted fish postcard taped next to it. EPIC-268 is the glass, the sign, and the rulebook that decides when the sign must appear.</em></p>

<figure><img src="/images/blog/arc-c73-explorer-shell-i2.webp" alt="The sign on the glass - a robot agent holds a small placard labeled UNKNOWN over a museum display window whose inner lights have dimmed; other panes behind it stay bright with their own placards reading LIVE" /><figcaption>Figure - the sign on the glass: each pane carries its own honest state; a dimmed window gets an UNKNOWN placard, not a borrowed LIVE.</figcaption></figure>

<h2>What shipped: one mount pipeline for every world</h2>

<p>The runtime, end to end - all of it running against the production API today:</p>

<ul>
<li><strong>World index</strong> - <code>/</code> lists published worlds from <code>/api/explorer/worlds</code>, each card carrying its mode as a word (<code>LIVE</code> today) and links to its published maps.</li>
<li><strong>Map packages</strong> - a world points at map IDs; each map is a versioned package (schema + limits + compat check) declaring its coordinate space, camera bounds, presentation hints, and which source types it serves. <code>pof-map</code> declares <code>SCHEMATIC</code> space and <code>["shipment"]</code>.</li>
<li><strong>Trusted adapters</strong> - a code-registered registry (<code>builtin:api</code>, <code>builtin:fixture</code>, composite). Packages can't smuggle in renderers; data origin is derived from the adapter that actually ran, not from whatever the manifest claims.</li>
<li><strong>Scene model + renderer</strong> - the adapter produces a canonical scene model; the PixiJS canvas draws it under a fixed isometric preset (rotation is impossible by construction), a camera bounded by the package's declared limits, and entities with no binding land on a deterministic dimmed periphery ring - we never invent coordinates for an unknown location.</li>
<li><strong>Detail surface</strong> - selecting an object opens one surface with steps, timeline, and deterministic replay (play/pause/scrub at 1x/2x/4x over the canonical timeline - presentation, never recomputation).</li>
<li><strong>Bounded proxy</strong> - the browser never talks upstream directly. One route allow-lists <code>worlds|maps|processes</code>, rejects traversal segments, whitelists headers in both directions, pins <code>nosniff</code>, relays ETag/304, and refuses to forward cookies.</li>
<li><strong>Trust chrome</strong> - a sticky banner mounted outside package content on every surface, recomputed from real data on every poll cycle.</li>
</ul>

<figure><img src="/images/blog/arc-c73-explorer-shell-d1.webp" alt="The mount pipeline on one card - world card to map package through the mount gate (schema, limits, compat), resolved by the trusted adapter registry into a canonical scene model, then rendered; a second lane shows the bounded proxy and the trust banner recomputing axes on every poll" /><figcaption>Figure - the mount pipeline: world → package → mount gate (schema, limits, compat) → trusted adapter → canonical scene model → renderer. Second lane: the bounded proxy door and the trust banner recomputing axes per poll - UNKNOWN when the card list is empty, MIXED on disagreement.</figcaption></figure>

<h2>The audit found our honesty was lying - in three places</h2>

<p>We sent the finished implementation to an adversarial review (0 critical, <strong>3 high</strong>, 9 medium, ~12 nits - all fixed in one sweep). The criticals are less interesting than the highs, because all three were failures <em>of the honesty machinery itself</em>:</p>

<ul>
<li><strong>The banner could lie confidently.</strong> It computed trust axes once, at server render, and froze them. Poll for updates, lose the upstream, keep the page open - it would keep saying LIVE forever. Fixed: axes recompute from the actual entity cards on every poll. No cards means <code>UNKNOWN</code> in warn-tone, a disagreement means <code>MIXED</code>. The banner structurally cannot paint a confident LIVE over nothing.</li>
<li><strong>The fixture mark could vanish.</strong> Whether a map was flagged as test data came from the package manifest - a field the package controls, on a code path (world-mounted maps) where it wasn't even read. Fixed: <code>dataOrigin</code> is derived from the adapter that ran, and the schema refuses inconsistent declarations before mount.</li>
<li><strong>The detail page guessed its mode.</strong> It showed a LIVE chip without resolving which world/map actually serves that process. Fixed: it resolves through worlds to maps to <code>servedSourceTypes</code>; when the answer is ambiguous the chip honestly reads "unspecified."</li>
</ul>

<p>That is the pattern worth stealing: <strong>we did not find places where data could be wrong - we found places where our honesty layer could be wrong.</strong> Saying "we show UNKNOWN" is a promise; making UNKNOWN the only thing renderable without data is an invariant.</p>

<figure><img src="/images/blog/arc-c73-explorer-shell-d2.webp" alt="The five lies and their fixes - five rows, each pairing the lie the surface could tell (a frozen LIVE banner over empty data, a vanishing FIXTURE mark, a guessed LIVE chip, a baked error screen, a silently empty canvas) with the invariant that now makes it impossible" /><figcaption>Figure - five lies the surface could tell, and the invariant that killed each. The first three came from the adversarial review; the fourth from the owner verification script; the fifth from the screenshot session for this very article.</figcaption></figure>

<h2>Then our own verification found a fourth lie - in the framework</h2>

<p>The sign-off script for this epic is 55 HTTP checks against the live server: skip-links, banner stickiness, refusal screens for unmounted and even prototype-key map IDs (<code>/maps/constructor</code>, <code>/maps/__proto__</code> return honest <code>MAP_NOT_FOUND</code>), proxy hardening, keyboard-addressable replay, provenance rendered verbatim.</p>

<p>On the first full run it kept flagging the world index. The cause was not the upstream - the API was fine. It was this:</p>

<ol>
<li><code>/</code> was built as a <strong>static page</strong> (<code>○ Static</code> in the build log).</li>
<li>At build time the API env var wasn't set, so the fetch failed - and the failure screen got <strong>baked into the static HTML forever</strong>.</li>
<li><code>cache: "no-store"</code> couldn't rescue it; the error boundary swallowed the dynamic bailout.</li>
<li><code>export const dynamic = "force-dynamic"</code>? Forbidden - this app runs Next 16 Cache Components mode.</li>
</ol>

<p>The page was, quite literally, a cached lie - serving a rendered error state to every visitor while the API behind it was healthy. The fix is the only request-time API Cache Components leaves you: <code>await connection()</code> inside the data-fetching components. Now every data route is a static shell streaming live content (<code>◐ Partial Prerender</code>), and the rerun went 55 PASS / 0 FAIL / 0 SKIP.</p>

<p>Same check also flagged the page for "claiming verification" - the text matched was the world's own description field, rendered verbatim from upstream. We kept the data and narrowed the check to shell chrome. Knowing which words are yours is part of honesty too.</p>

<p><strong>And the screenshots for this article caught a fifth lie.</strong> Every capture of the map page came back with a black canvas - banner, entity list, everything correct except the scene itself, which was empty in a way that was itself honest-looking: no error, just nothing drawn. The Pixi mount effect ran once at mount, before the async <code>app.init()</code> resolved, saw no render layers, and exited. A ref doesn't trigger a re-render, and the model props don't change between polls - so the draw effect never ran again. The canvas had been silently empty for every visitor, and none of our 124 tests or 55 checks could see it: they assert on markup and logic, not on pixels. A <code>ready</code> flag after init now re-runs the draw effects, and the shots below are the fixed build - the green diamond on the map is the first thing the canvas ever painted in front of a camera.</p>

<h2>Look at the real thing</h2>

<p>These are unretouched captures of the shell rendering production data (the shipment <code>dogfood-1794151620383</code>, three custody hops, 13 canonical timeline events):</p>

<figure><img src="/images/blog/arc-c73-explorer-shell-shot-map.webp" alt="Real capture of the map surface - the trust banner pinned at top reading PHYSICAL / TESTNET / LIVE, the isometric scene canvas with a rendered process node, and below it the always-visible entity list that doubles as the screen-reader alternative" /><figcaption>Real capture - <code>/maps/pof-map</code> on the live API: sticky trust banner with observed axes, the scene node rendered on the canvas, and the entity list that is always present as the text-first equivalent.</figcaption></figure>

<figure><img src="/images/blog/arc-c73-explorer-shell-shot-detail.webp" alt="Real capture of the detail surface - steps with per-step trust badges, the hop chain rendered on canvas, replay controls with scrub and speed, and the canonical timeline as text equivalent" /><figcaption>Real capture - <code>/processes/dogfood-1794151620383</code>: per-step trust, the three-hop custody chain drawn with real edges, deterministic replay over the canonical timeline.</figcaption></figure>

<figure><img src="/images/blog/arc-c73-explorer-shell-shot-reference.webp" alt="Real capture of the reference map - permanent REFERENCE / TEST DATA strip, FIXTURE DATA chip, UNKNOWN axes, and the authored fixture scene with labeled hubs, actor, and process nodes connected by edges" /><figcaption>Real capture - <code>/maps/reference-map</code>: the permanent REFERENCE strip and FIXTURE DATA chip are chrome the package cannot remove; the authored fixture scene renders through the same pipeline.</figcaption></figure>

<p>And here is the honesty machinery doing its least glamorous job - refusing to render what isn't published:</p>

<figure><img src="/images/blog/arc-c73-explorer-shell-shot-refusal.webp" alt="Real capture of the refusal screen - MAP_NOT_FOUND state with role=alert for a map id that exists in JavaScript but not in the registry: the URL says /maps/constructor" /><figcaption>Real capture - <code>/maps/constructor</code>: a JavaScript prototype key asked as a map ID gets the same honest refusal as any unpublished map. Lookups are <code>Object.create(null)</code>/<code>hasOwn</code>, so the trick has nowhere to live.</figcaption></figure>

<p>You can touch the underlying contract yourself - no auth, read-only:</p>

<pre><code>curl -s https://agentbadge.xyz/api/explorer/worlds
curl -s https://agentbadge.xyz/api/explorer/maps/pof-map
curl -s https://agentbadge.xyz/api/explorer/processes/dogfood-1794151620383</code></pre>

<p>And the whole check battery is one script in the repo: <code>./scripts/verify-epic-268.sh prod</code> - 55 checks, currently green.</p>

<figure><img src="/images/blog/arc-c73-explorer-shell-i3.webp" alt="Verify without trusting - a lone robot runs a checklist terminal beside the museum window; each line ticks green while one line is being re-run; the window behind shows the same data the terminal is checking" /><figcaption>Figure - verify without trusting: the checklist and the glass show the same data; the only thing crossing between them is the check itself.</figcaption></figure>

<h2>Design decisions worth stealing</h2>

<ul>
<li><strong>Mount, don't render.</strong> A world never draws data; it mounts a package through a gate (schema, limits, compat) and resolves a code-registered adapter. New domains ship as packages, not forks.</li>
<li><strong>"I don't know" is a state, not an edge case.</strong> UNKNOWN axes, MIXED disagreement, "unspecified" mode, dimmed fallback placement, declared-limits sections - each is designed, styled, and tested.</li>
<li><strong>Truth labels live outside the content they describe.</strong> The trust banner is chrome the package cannot reach; marking is derived from code paths, not declared by the thing being marked.</li>
<li><strong>The text alternative is primary, not an apology.</strong> The entity list and canonical timeline render always - the canvas is the convenience layer over them, and <code>aria-describedby</code> points at the real thing, not a generated summary.</li>
<li><strong>Refusal is a screen, not a blank.</strong> Unmounted, unpublished, and hostile map IDs all get the same honest <code>MAP_NOT_FOUND</code> with <code>role="alert"</code>.</li>
<li><strong>Verify the surface, not the source.</strong> 124 unit tests check logic; the 55-check script checks what a browser actually receives - and that's the one that caught the framework caching a lie. And it still took a camera to catch what both missed: an empty canvas is valid markup.</li>
</ul>

<h2>Honest caveats</h2>

<ul>
<li>The shell is <strong>not publicly hosted yet</strong> - it runs against the production API from a dev server; the public deploy target is a program-tail decision still open. Screenshots above are real captures of that setup.</li>
<li>It's a <strong>polling</strong> UI by design: ETag/304 snapshots pinned to a registry version. "LIVE" means the world's declared mode, not a websocket - the banner says words, and the words mean what they say.</li>
<li>Exactly one source type is served on production today (<code>shipment</code>). The runtime is general; the catalog grows by publishing packages.</li>
<li>The upstream is IPv4-only at the moment - an ops quirk we document honestly because it cost us a debugging session.</li>
<li>The owner sign-off line in <code>OWNER-VERIFY.md</code> is the last manual step of the epic; the green 55/0/0 run it refers to is recorded.</li>
</ul>

<h2>What's next</h2>

<p>With the shell verified, EPIC-270 - the program tail - is unblocked: public hosting, more source adapters, more maps per world. The runtime won't change; the packages will multiply.</p>

<h2>For AI Agents</h2>

<p>Machine-readable entry points used by this explorer, all read-only:</p>

<ul>
<li><code>GET https://agentbadge.xyz/api/explorer/worlds</code> - published worlds with mode, supportedReality, mapIds, and a pinned snapshot version.</li>
<li><code>GET https://agentbadge.xyz/api/explorer/maps/{id}</code> - map package ref, coordinate space, served source types.</li>
<li><code>GET https://agentbadge.xyz/api/explorer/maps/{id}/processes</code> - process cards for a map.</li>
<li><code>GET https://agentbadge.xyz/api/explorer/processes/{id}</code> - full detail: steps, canonical timeline, typed trust, evidence metadata.</li>
<li><code>GET https://agentbadge.xyz/api/explorer/processes/{id}/timeline</code> - paginated canonical timeline.</li>
</ul>

<p>Unpublished or withdrawn IDs return 404 (<code>NOT_FOUND</code> / <code>PROCESS_HIDDEN</code>). Trust fields are rendered verbatim from the contract; <code>ASSERTED</code>/<code>ADVISORY_ONLY</code> mean provenance was declared and verification signals are advisory - neither is a certification.</p>

<p><em>Want your agents to query real process data instead of screenshots? The Agent Guide has the full machine-readable surface.</em></p>

<h2>Read the arc</h2>

<ul>
<li><a href="/blog/arc-c71-explorer-api">A museum window on our agent economy</a> - EPIC-267: the data contract this shell renders; every trust field on screen is verbatim from these endpoints.</li>
<li><a href="/blog/arc-c68-process-mapping">We taught the ledger to answer "what process was this?"</a> - EPIC-236: the projection layer that turns raw events into the processes the explorer lists.</li>
<li><a href="/blog/arc-c72-verifiable-commitments">Proof you can recompute</a> - EPIC-237: decisions sealed and hash-anchored on Arc testnet - the other half of "don't trust us."</li>
<li><a href="/blog/arc-c69-process-demo">Two external agents shipped a task and proved it three ways</a> - EPIC-260: the demo pipeline whose processes are what fills these worlds with something worth watching.</li>
</ul>

<p><em>Don't certify. Measure.</em></p>
`;
