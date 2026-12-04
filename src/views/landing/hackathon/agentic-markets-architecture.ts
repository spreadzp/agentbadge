// EPIC-283: architecture diagram for the Agentic Markets verification hub.
import { html, raw } from "hono/html";
import { sectionWrapper } from "./shared";

export function ArchitectureSection() {
  const svgStyle = raw(`<style>
    @keyframes agentic-flow { to { stroke-dashoffset: -24; } }
    .agentic-line { stroke-dasharray: 7 5; animation: agentic-flow 1.4s linear infinite; }
    .agentic-node { fill: rgb(15 23 42 / 0.88); stroke-width: 1.5; rx: 12; }
    .agentic-title { fill: rgb(248 250 252); font-size: 13px; font-weight: 700; text-anchor: middle; }
    .agentic-sub { fill: rgb(148 163 184); font-size: 10px; text-anchor: middle; }
    .agentic-code { fill: rgb(110 231 183); font-family: monospace; font-size: 9px; text-anchor: middle; }
    .agentic-step { fill: rgb(252 211 77); font-size: 10px; font-weight: 700; text-anchor: middle; }
    .agentic-lane { fill: rgb(226 232 240); font-size: 10px; font-weight: 700; text-anchor: middle; letter-spacing: .08em; }
  </style>`);

  return sectionWrapper("architecture", "", html`
    <div>
      <div class="max-w-3xl">
        <h2 class="text-3xl font-bold tracking-tight text-white">How the machine payment becomes verifiable work</h2>
        <p class="mt-4 leading-7 text-slate-400">
          The SDK is the connective tissue, not a demo script. The buyer keeps its key locally, the merchant sees only
          payment evidence, Blocky402 settles the transfer, and the server leaves two independent artifacts behind:
          evidence for the operation and a usage record for the metering truth.
        </p>
        <div class="mt-6 space-y-3 text-sm text-slate-400">
          <div class="flex gap-3"><span class="mt-2 h-2 w-2 rounded-full bg-indigo-400"></span><span><strong class="text-white">Indigo</strong> is ordinary HTTP: probe, signed retry, response.</span></div>
          <div class="flex gap-3"><span class="mt-2 h-2 w-2 rounded-full bg-emerald-400"></span><span><strong class="text-emerald-200">Emerald</strong> is settlement: facilitator verification and the Hedera transfer.</span></div>
          <div class="flex gap-3"><span class="mt-2 h-2 w-2 rounded-full bg-amber-400"></span><span><strong class="text-amber-200">Amber</strong> is auditability: evidence, usage and independent Hashscan verification.</span></div>
        </div>
      </div>

      <div class="mt-10 space-y-3 lg:hidden">
        ${MobileFlowStep("indigo", "1–2", "Probe and receive 402", "The buyer calls a paid API route; the merchant returns exact Hedera network, asset, amount and payTo requirements.")}
        ${MobileFlowStep("indigo", "3–4", "Sign locally and retry", "The x402-hedera payer signs with the local key and retries with payment evidence. The key never leaves buyer-side control.")}
        ${MobileFlowStep("emerald", "5–7", "Verify, settle, execute", "Merchant middleware asks Blocky402 to verify and settle on Hedera testnet, then runs the paid operation.")}
        ${MobileFlowStep("amber", "8–11", "Record and audit", "Evidence and usage expose transaction, payer, completion and consumption; the judge checks HTTP output and Hashscan independently.")}
      </div>

      <div class="mt-10 hidden overflow-x-auto rounded-2xl border border-slate-800 bg-slate-950/80 p-4 shadow-2xl shadow-black/30 lg:block">
        <svg viewBox="0 0 960 500" class="min-w-[820px] w-full" role="img" aria-labelledby="agentic-arch-title agentic-arch-desc" xmlns="http://www.w3.org/2000/svg">
          <title id="agentic-arch-title">Agentic Markets x402 Hedera architecture</title>
          <desc id="agentic-arch-desc">A buyer agent uses the x402-hedera payer client to answer a 402 challenge. Merchant middleware verifies and settles through Blocky402 on Hedera testnet, runs the paid operation, and exposes evidence plus usage records for independent verification.</desc>
          ${svgStyle}
          <defs>
            <marker id="agentic-arrow-indigo" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="rgb(129 140 248)" /></marker>
            <marker id="agentic-arrow-emerald" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="rgb(52 211 153)" /></marker>
            <marker id="agentic-arrow-amber" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="rgb(251 191 36)" /></marker>
          </defs>

          <rect x="18" y="28" width="210" height="430" rx="16" fill="rgb(79 70 229 / 0.06)" stroke="rgb(129 140 248)" stroke-width="1.4" stroke-dasharray="7 5" />
          <text class="agentic-lane" x="123" y="52">BUYER SIDE</text>

          <rect x="275" y="28" width="385" height="430" rx="16" fill="rgb(16 185 129 / 0.045)" stroke="rgb(52 211 153)" stroke-width="1.4" stroke-dasharray="7 5" />
          <text class="agentic-lane" x="467" y="52">AGENTBADGE DEPLOYMENT</text>

          <rect x="710" y="28" width="230" height="430" rx="16" fill="rgb(245 158 11 / 0.045)" stroke="rgb(251 191 36)" stroke-width="1.4" stroke-dasharray="7 5" />
          <text class="agentic-lane" x="825" y="52">PUBLIC VERIFIERS</text>

          <rect class="agentic-node" x="45" y="80" width="156" height="68" stroke="rgb(129 140 248)" />
          <text class="agentic-title" x="123" y="106">Buyer agent</text>
          <text class="agentic-sub" x="123" y="124">examples/hedera-agent-buyer</text>
          <text class="agentic-code" x="123" y="139">no signup · no API key</text>

          <rect class="agentic-node" x="45" y="205" width="156" height="70" stroke="rgb(129 140 248)" />
          <text class="agentic-title" x="123" y="231">Payer client</text>
          <text class="agentic-sub" x="123" y="249">@agentbadge/x402-hedera</text>
          <text class="agentic-code" x="123" y="264">signs exact transfer</text>

          <rect class="agentic-node" x="45" y="333" width="156" height="62" stroke="rgb(129 140 248)" />
          <text class="agentic-title" x="123" y="359">Local key</text>
          <text class="agentic-sub" x="123" y="377">never leaves the agent</text>
          <text class="agentic-code" x="123" y="391">Hedera private key</text>

          <rect class="agentic-node" x="305" y="80" width="155" height="68" stroke="rgb(52 211 153)" />
          <text class="agentic-title" x="382" y="106">Paid API route</text>
          <text class="agentic-sub" x="382" y="124">market-feed · scan · EaaS</text>
          <text class="agentic-code" x="382" y="139">/api/v1/hedera-commerce</text>

          <rect class="agentic-node" x="495" y="80" width="140" height="68" stroke="rgb(52 211 153)" />
          <text class="agentic-title" x="565" y="106">Merchant SDK</text>
          <text class="agentic-sub" x="565" y="124">dynamic price + verify</text>
          <text class="agentic-code" x="565" y="139">paymentMiddleware()</text>

          <rect class="agentic-node" x="305" y="218" width="155" height="70" stroke="rgb(251 191 36)" />
          <text class="agentic-title" x="382" y="244">Paid operation</text>
          <text class="agentic-sub" x="382" y="262">scan rules / feed / policy</text>
          <text class="agentic-code" x="382" y="277">actualUnits measured</text>

          <rect class="agentic-node" x="495" y="218" width="140" height="70" stroke="rgb(251 191 36)" />
          <text class="agentic-title" x="565" y="244">Evidence + usage</text>
          <text class="agentic-sub" x="565" y="262">tx · payer · opCompleted</text>
          <text class="agentic-code" x="565" y="277">discrepancy explicit</text>

          <rect class="agentic-node" x="390" y="355" width="180" height="62" stroke="rgb(251 191 36)" />
          <text class="agentic-title" x="480" y="381">Public audit endpoints</text>
          <text class="agentic-sub" x="480" y="399">GET /usage/:evidenceRef</text>
          <text class="agentic-code" x="480" y="412">no credential required</text>

          <rect class="agentic-node" x="742" y="80" width="166" height="68" stroke="rgb(52 211 153)" />
          <text class="agentic-title" x="825" y="106">Blocky402 facilitator</text>
          <text class="agentic-sub" x="825" y="124">verify + settle</text>
          <text class="agentic-code" x="825" y="139">trust boundary explicit</text>

          <rect class="agentic-node" x="742" y="205" width="166" height="70" stroke="rgb(52 211 153)" />
          <text class="agentic-title" x="825" y="231">Hedera testnet</text>
          <text class="agentic-sub" x="825" y="249">HBAR transfer finalized</text>
          <text class="agentic-code" x="825" y="264">asset 0.0.0 · tinybar</text>

          <rect class="agentic-node" x="742" y="333" width="166" height="62" stroke="rgb(251 191 36)" />
          <text class="agentic-title" x="825" y="359">Judge / Hashscan</text>
          <text class="agentic-sub" x="825" y="377">independent verification</text>
          <text class="agentic-code" x="825" y="391">public transaction lookup</text>

          <line class="agentic-line" x1="202" y1="105" x2="300" y2="105" stroke="rgb(129 140 248)" stroke-width="2" marker-end="url(#agentic-arrow-indigo)" />
          <text class="agentic-step" x="250" y="96">1 probe</text>

          <path class="agentic-line" d="M 382 149 C 360 184 250 178 205 205" fill="none" stroke="rgb(129 140 248)" stroke-width="2" marker-end="url(#agentic-arrow-indigo)" />
          <text class="agentic-step" x="288" y="178">2 HTTP 402</text>

          <line class="agentic-line" x1="123" y1="276" x2="123" y2="328" stroke="rgb(129 140 248)" stroke-width="2" marker-end="url(#agentic-arrow-indigo)" />
          <text class="agentic-step" x="147" y="307">3 sign</text>

          <path class="agentic-line" d="M 202 360 C 300 342 470 232 552 151" fill="none" stroke="rgb(129 140 248)" stroke-width="2" marker-end="url(#agentic-arrow-indigo)" />
          <text class="agentic-step" x="356" y="315">4 signed retry</text>

          <line class="agentic-line" x1="636" y1="114" x2="737" y2="114" stroke="rgb(52 211 153)" stroke-width="2" marker-end="url(#agentic-arrow-emerald)" />
          <text class="agentic-step" x="688" y="105">5 verify</text>

          <line class="agentic-line" x1="825" y1="149" x2="825" y2="200" stroke="rgb(52 211 153)" stroke-width="2" marker-end="url(#agentic-arrow-emerald)" />
          <text class="agentic-step" x="858" y="178">6 settle</text>

          <path class="agentic-line" d="M 742 250 C 690 250 650 180 623 150" fill="none" stroke="rgb(52 211 153)" stroke-width="2" marker-end="url(#agentic-arrow-emerald)" />
          <text class="agentic-step" x="690" y="220">7 settled</text>

          <path class="agentic-line" d="M 545 149 C 520 182 435 190 397 214" fill="none" stroke="rgb(251 191 36)" stroke-width="2" marker-end="url(#agentic-arrow-amber)" />
          <text class="agentic-step" x="476" y="180">8 execute</text>

          <line class="agentic-line" x1="461" y1="253" x2="490" y2="253" stroke="rgb(251 191 36)" stroke-width="2" marker-end="url(#agentic-arrow-amber)" />
          <text class="agentic-step" x="476" y="242">9 record</text>

          <path class="agentic-line" d="M 565 289 C 565 327 525 338 505 351" fill="none" stroke="rgb(251 191 36)" stroke-width="2" marker-end="url(#agentic-arrow-amber)" />
          <text class="agentic-step" x="570" y="326">10 expose</text>

          <path class="agentic-line" d="M 571 386 C 650 386 690 368 737 364" fill="none" stroke="rgb(251 191 36)" stroke-width="2" marker-end="url(#agentic-arrow-amber)" />
          <text class="agentic-step" x="657" y="375">11 audit</text>

          <path class="agentic-line" d="M 825 276 C 825 302 825 312 825 329" fill="none" stroke="rgb(251 191 36)" stroke-width="2" marker-end="url(#agentic-arrow-amber)" />
          <text class="agentic-step" x="853" y="307">12 lookup</text>
        </svg>
      </div>
    </div>

    <div class="mt-8 grid gap-4 md:grid-cols-3">
      <div class="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
        <h3 class="text-sm font-semibold text-white">Trust boundary is visible</h3>
        <p class="mt-2 text-sm leading-6 text-slate-400">The facilitator can settle or fail settlement, but it never receives the buyer key and does not invent usage.</p>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
        <h3 class="text-sm font-semibold text-white">Payment and work are separate facts</h3>
        <p class="mt-2 text-sm leading-6 text-slate-400">A settled transfer does not silently imply success; the usage record can expose a paid-but-failed operation.</p>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
        <h3 class="text-sm font-semibold text-white">Verification does not trust the demo</h3>
        <p class="mt-2 text-sm leading-6 text-slate-400">A judge can reproduce the 402, pay from their own account, query usage publicly, and inspect Hashscan independently.</p>
      </div>
    </div>
  `);
}

function MobileFlowStep(color: "indigo" | "emerald" | "amber", steps: string, title: string, desc: string) {
  const dot = color === "indigo" ? "bg-indigo-400" : color === "emerald" ? "bg-emerald-400" : "bg-amber-400";
  const text = color === "indigo" ? "text-indigo-200" : color === "emerald" ? "text-emerald-200" : "text-amber-200";
  return html`<article class="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
    <div class="flex items-start gap-3">
      <span class="mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${dot}"></span>
      <div>
        <div class="font-mono text-xs font-semibold ${text}">${steps}</div>
        <h3 class="mt-1 text-sm font-semibold text-white">${title}</h3>
        <p class="mt-2 text-sm leading-6 text-slate-400">${desc}</p>
      </div>
    </div>
  </article>`;
}
