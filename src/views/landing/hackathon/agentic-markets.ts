// EPIC-283: Agentic Markets hackathon verification hub.
// Judge-facing page: what to verify, where the proof is, and how to reproduce it.
import { html } from "hono/html";
import { sectionWrapper } from "./shared";
import { ArchitectureSection } from "./agentic-markets-architecture";
import { InteractiveProbeSection } from "./agentic-markets-probe";

const PR_URL = "https://github.com/spreadzp/agentbadge/pull/10";
const PR_PROOF_URL = "https://github.com/spreadzp/agentbadge/pull/11";
const PR_CONSOLE_URL = "https://github.com/spreadzp/agentbadge/pull/12";
const PR_SUBMISSION_URL = "https://github.com/spreadzp/agentbadge/pull/13";
const TAG_URL = "https://github.com/spreadzp/agentbadge/tree/hackathon-agentic-markets-v2";
const BUYER_URL = "https://github.com/spreadzp/agentbadge/tree/hackathon-agentic-markets-v2/examples/hedera-agent-buyer";
const SDK_URL = "https://github.com/spreadzp/agentbadge/tree/hackathon-agentic-markets-v2/packages/x402-hedera";
const AI_DISCLOSURE_URL = "https://github.com/spreadzp/agentbadge/blob/hackathon-agentic-markets-v2/AI-DISCLOSURE.md";
const SUBMISSION_PACKAGE_URL = "https://github.com/spreadzp/agentbadge/blob/hackathon-agentic-markets-v2/docs/AGENTIC-MARKETS-SUBMISSION.md";
const HASHSCAN_MARKET = "https://hashscan.io/testnet/transaction/0.0.7162784-1796325485-856761768";
const HASHSCAN_SCAN = "https://hashscan.io/testnet/transaction/0.0.7162784-1796377525-027738784";
const LIVE_USAGE_URL = "https://agentbadge.xyz/api/v1/hedera-commerce/usage/0.0.7162784%401796377525.027738784";
const HASHSCAN_EAAS = "https://hashscan.io/testnet/transaction/0.0.7162784-1796329533-745154916";

export function AgenticMarketsHackathonPage() {
  return html`<div class="overflow-x-hidden">
    ${Hero()}
    ${InteractiveProbeSection()}
    ${ArchitectureSection()}
    ${VerifyPath()}
    ${ApiSurface()}
    ${MeteredUsage()}
    ${ProofSection()}
    ${SdkSection()}
    ${FooterCta()}
  </div>`;
}

function Hero() {
  return html`<section class="relative overflow-hidden bg-slate-950">
    <div class="absolute inset-0 opacity-30" aria-hidden="true">
      <div class="absolute left-1/2 top-0 h-96 w-96 -translate-x-1/2 rounded-full bg-indigo-600/20 blur-3xl"></div>
      <div class="absolute bottom-0 right-0 h-72 w-72 rounded-full bg-emerald-500/10 blur-3xl"></div>
    </div>
    <div class="relative mx-auto grid max-w-6xl gap-12 px-6 py-20 sm:px-8 lg:grid-cols-[1.1fr_0.9fr] lg:px-12 lg:py-24">
      <div>
        <div class="flex flex-wrap gap-2 text-xs font-semibold">
          <span class="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-emerald-300">Hedera testnet</span>
          <span class="rounded-full border border-indigo-500/40 bg-indigo-500/10 px-3 py-1 text-indigo-300">x402 v2</span>
          <span class="rounded-full border border-slate-600 bg-slate-900/80 px-3 py-1 text-slate-300">ETHGlobal Agentic Markets</span>
          <span class="rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-amber-300">continuity / ship-a-feature</span>
        </div>
        <h1 class="mt-8 max-w-3xl text-balance text-4xl font-bold tracking-tight text-white sm:text-5xl lg:text-6xl">
          Agents can pay in HBAR — and the receipt confesses what happened.
        </h1>
        <p class="mt-6 max-w-2xl text-lg leading-8 text-slate-300">
          Paid, completed and consumed are separate facts. AgentBadge's reference deployment sells three
          machine-payable APIs through
          <code class="rounded bg-slate-800 px-1.5 py-0.5 text-sm text-emerald-300">@agentbadge/x402-hedera</code>:
          no signup, no API key, no custodial wallet.
        </p>
        <div class="mt-8 flex flex-wrap gap-4">
          <a href="#verify" class="rounded-lg bg-emerald-500 px-6 py-3 text-sm font-semibold text-emerald-950 transition hover:bg-emerald-400">Verify the submission</a>
          <a href="${PR_URL}" target="_blank" rel="noopener" class="rounded-lg border border-slate-600 px-6 py-3 text-sm font-semibold text-slate-200 transition hover:border-slate-400 hover:text-white">Open the pull request</a>
        </div>
      </div>

      <div class="rounded-2xl border border-slate-700/60 bg-slate-900/80 p-6 shadow-2xl shadow-black/30">
        <div class="flex items-center justify-between border-b border-slate-800 pb-4">
          <h2 class="text-sm font-semibold text-white">Payment round trip</h2>
          <span class="font-mono text-xs text-slate-500">x402 + Hedera</span>
        </div>
        <ol class="mt-5 space-y-4">
          ${FlowStep("1", "Probe", "402 Payment Required carries exact network, asset, amount and payTo.")}
          ${FlowStep("2", "Sign", "The buyer signs a Hedera transfer locally; the key never leaves the agent.")}
          ${FlowStep("3", "Settle", "Blocky402 verifies and settles on testnet, subsidizing the network fee.")}
          ${FlowStep("4", "Audit", "Evidence and UsageRecord expose tx, payer, paid amount, actual consumption and discrepancy.")}
        </ol>
        <div class="mt-6 rounded-xl border border-emerald-800/40 bg-emerald-950/20 p-4">
          <p class="text-xs font-semibold uppercase tracking-wide text-emerald-300">Judge shortcut</p>
          <p class="mt-2 text-sm leading-6 text-slate-300">Run the zero-key probe below first, then make your own real testnet purchase in about five minutes.</p>
        </div>
      </div>
    </div>
  </section>`;
}

function FlowStep(num: string, title: string, desc: string) {
  return html`<li class="flex gap-3">
    <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-800 font-mono text-xs font-bold text-emerald-300">${num}</span>
    <div><h3 class="text-sm font-semibold text-white">${title}</h3><p class="mt-1 text-sm leading-6 text-slate-400">${desc}</p></div>
  </li>`;
}

function VerifyPath() {
  return sectionWrapper("verify", "", html`
    <div class="grid gap-10 lg:grid-cols-[0.85fr_1.15fr]">
      <div>
        <h2 class="text-3xl font-bold tracking-tight text-white">What a judge should verify</h2>
        <p class="mt-4 leading-7 text-slate-400">
          The shortest path is intentionally mechanical. It does not require trusting our screenshots:
          every important claim is either a live HTTP response, a public GitHub artifact, or a Hashscan transaction.
        </p>
        <a href="${BUYER_URL}" target="_blank" rel="noopener" class="mt-6 inline-flex rounded-lg bg-indigo-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-indigo-500">Open judge quickstart</a>
      </div>
      <div class="space-y-4">
        ${VerifyCard("01", "Zero-key discovery", "Run bun run inspect in examples/hedera-agent-buyer. Expect HTTP 402 plus decoded requirements: hedera:testnet, asset 0.0.0, exact tinybar amount, payTo 0.0.5266613.", "No Hedera account needed")}
        ${VerifyCard("02", "Free metering quote", "POST /scan-report/quote with one bundle and with two bundles. The quote is free, and the price changes with estimated rules volume.", "Proves metered pricing before payment")}
        ${VerifyCard("03", "Real buyer payment", "Add a portal-created testnet key, run bun run buy, and open the returned Hashscan URL. The payer is your own account, not a prerecorded wallet.", "Real testnet settlement")}
        ${VerifyCard("04", "Usage honesty", "After a paid scan-report, GET /usage/{evidenceRef}. Check paidAmountAtomic, estimatedUnits, actualUnits, opCompleted and discrepancy as separate facts.", "Paid ≠ completed ≠ consumed")}
        ${VerifyCard("05", "SDK reuse", "Inspect packages/x402-hedera. The merchant middleware and payer client are small TypeScript modules, not a one-off demo script.", "Developer-tool claim")}
      </div>
    </div>
  `);
}

function VerifyCard(num: string, title: string, desc: string, proof: string) {
  return html`<article class="rounded-xl border border-slate-700/50 bg-slate-950/60 p-5">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="flex items-start gap-4">
        <span class="font-mono text-sm font-bold text-indigo-300">${num}</span>
        <div>
          <h3 class="font-semibold text-white">${title}</h3>
          <p class="mt-2 text-sm leading-6 text-slate-400">${desc}</p>
        </div>
      </div>
      <span class="rounded-full border border-emerald-700/40 bg-emerald-950/30 px-3 py-1 text-xs font-medium text-emerald-300">${proof}</span>
    </div>
  </article>`;
}

function ApiSurface() {
  return sectionWrapper("api", "bg-slate-950/40", html`
    <h2 class="text-3xl font-bold tracking-tight text-white">Live API surface</h2>
    <p class="mt-3 max-w-3xl leading-7 text-slate-400">
      All paid routes use exact HBAR payment requirements on Hedera testnet. The scan report is deliberately metered;
      the two fixed-price endpoints keep the comparison simple.
    </p>
    <div class="mt-8 overflow-x-auto rounded-xl border border-slate-800">
      <table class="w-full min-w-[760px] text-left text-sm">
        <thead class="bg-slate-900 text-xs uppercase tracking-wide text-slate-500">
          <tr><th class="px-5 py-4 font-medium">Capability</th><th class="px-5 py-4 font-medium">Endpoint</th><th class="px-5 py-4 font-medium">Price</th><th class="px-5 py-4 font-medium">What to check</th></tr>
        </thead>
        <tbody class="divide-y divide-slate-800 bg-slate-950/50 text-slate-300">
          ${ApiRow("Market feed snapshot", "GET /api/v1/hedera-commerce/market-feed", "0.002 ℏ", "Simplest paid purchase; ideal first judge transaction.")}
          ${ApiRow("EaaS policy evaluation", "POST /api/v1/hedera-commerce/eaas-evaluate", "0.005 ℏ", "A second capability with a different input schema and price.")}
          ${ApiRow("Agent-readiness scan", "POST /api/v1/hedera-commerce/scan-report", "0.001 + 0.00005 ℏ/rule · cap 0.012 ℏ", "PAYMENT-REQUIRED amount changes with requested bundles.")}
          ${ApiRow("Scan quote", "POST /api/v1/hedera-commerce/scan-report/quote", "free", "Returns estimatedUnits and priceAtomic before payment.")}
          ${ApiRow("Usage record", "GET /api/v1/hedera-commerce/usage/:evidenceRef", "free", "Exposes paid/op/actual/discrepancy after a settled scan.")}
        </tbody>
      </table>
    </div>
  `);
}

function ApiRow(name: string, endpoint: string, price: string, note: string) {
  return html`<tr>
    <td class="px-5 py-4 font-medium text-white">${name}</td>
    <td class="px-5 py-4 font-mono text-xs text-indigo-300">${endpoint}</td>
    <td class="px-5 py-4 text-xs text-emerald-300">${price}</td>
    <td class="px-5 py-4 text-xs leading-5 text-slate-400">${note}</td>
  </tr>`;
}

function MeteredUsage() {
  return html`<section class="bg-slate-950">
    <div class="mx-auto grid max-w-6xl gap-10 px-6 py-16 sm:px-8 lg:grid-cols-2 lg:px-12">
      <div class="min-w-0">
        <h2 class="text-3xl font-bold tracking-tight text-white">Metering without hiding the mismatch</h2>
        <p class="mt-4 leading-7 text-slate-400">
          The scan price is fixed before payment from estimated rule volume. After settlement, the server records what was paid,
          whether the operation completed, and how many rules were actually evaluated. If estimate and reality diverge, the
          discrepancy is visible — there is no silent second charge and no fake success state.
        </p>
        <div class="mt-6 rounded-xl border border-amber-700/40 bg-amber-950/20 p-5">
          <h3 class="font-semibold text-amber-200">Deliberate upfront settlement</h3>
          <p class="mt-2 text-sm leading-6 text-slate-300">
            scan-report settles before the handler so even a paid-but-failed operation produces
            <code class="rounded bg-slate-800 px-1 text-xs text-amber-200">opCompleted=false</code>. That is the honest market
            signal judges should see; refund policy is explicitly out of scope for the hackathon slice.
          </p>
        </div>
      </div>
      <div class="min-w-0 rounded-2xl border border-slate-700/60 bg-slate-900/70 p-5 shadow-xl shadow-black/20">
        <div class="flex items-center justify-between border-b border-slate-800 pb-3">
          <span class="text-sm font-semibold text-white">Example UsageRecord shape</span>
          <span class="font-mono text-xs text-slate-500">JSON</span>
        </div>
        <pre class="mt-4 overflow-x-auto text-xs leading-6 text-slate-300"><code>{
  "evidenceRef": "0.0.7162784@1796377525.027738784",
  "skuId": "hedera:scan-report",
  "payer": "0.0.5266614",
  "paidAmountAtomic": "300000",
  "estimatedUnits": 40,
  "actualUnits": 19,
  "opCompleted": true,
  "discrepancy": {
    "kind": "over_estimate",
    "delta": 21
  }
}</code></pre>
      </div>
    </div>
  </section>`;
}

function ProofSection() {
  return sectionWrapper("proof", "", html`
    <div class="flex flex-wrap items-end justify-between gap-6">
      <div>
        <h2 class="text-3xl font-bold tracking-tight text-white">Public proof, not screenshots</h2>
        <p class="mt-3 max-w-2xl leading-7 text-slate-400">These testnet transactions were produced by the reference buyer flow and are independently checkable on Hashscan.</p>
      </div>
      <span class="rounded-full border border-slate-700 px-3 py-1 text-xs text-slate-400">Hedera testnet · verifier-confirmed evidence</span>
    </div>
    <div class="mt-8 grid gap-4 md:grid-cols-3">
      ${ProofCard("market-feed", "0.002 ℏ", HASHSCAN_MARKET)}
      ${ProofCard("scan-report", "0.003 ℏ · dynamic metered proof", HASHSCAN_SCAN)}
      ${ProofCard("eaas-evaluate", "0.005 ℏ", HASHSCAN_EAAS)}
    </div>
    <div class="mt-6 rounded-xl border border-emerald-800/40 bg-emerald-950/20 p-5">
      <h3 class="font-semibold text-emerald-200">Latest verifier-confirmed scan usage</h3>
      <p class="mt-2 text-sm leading-6 text-slate-300">
        Paid 0.003 ℏ for an estimated 40 rules; the scan completed with 19 actual rules, so the public record shows
        <code class="rounded bg-slate-800 px-1 text-xs text-emerald-200">over_estimate delta=21</code> instead of hiding the mismatch.
      </p>
      <a class="mt-3 inline-flex text-sm text-emerald-300 underline decoration-emerald-500/50 underline-offset-4 hover:text-emerald-200" target="_blank" rel="noopener" href="${LIVE_USAGE_URL}">Open the live UsageRecord JSON</a>
    </div>
    <div class="mt-8 rounded-xl border border-slate-800 bg-slate-950/70 p-5">
      <h3 class="font-semibold text-white">Submission artifacts</h3>
      <div class="mt-4 flex flex-wrap gap-4 text-sm">
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${PR_URL}">PR #10 · x402 rail</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${PR_PROOF_URL}">PR #11 · live proof</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${PR_CONSOLE_URL}">PR #12 · browser console</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${PR_SUBMISSION_URL}">PR #13 · submission package</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${TAG_URL}">Final immutable tag</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${SDK_URL}">SDK source</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${BUYER_URL}">Judge quickstart</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${AI_DISCLOSURE_URL}">AI disclosure</a>
        <a class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200" target="_blank" rel="noopener" href="${SUBMISSION_PACKAGE_URL}">Submission package</a>
      </div>
      <p class="mt-4 text-sm leading-6 text-slate-400">The deployed main commit becomes the immutable submission reference after final freeze; the <code class="rounded bg-slate-800 px-1 text-xs text-emerald-200">/api/v1</code> contract remains stable while unrelated product work continues.</p>
    </div>
  `);
}

function ProofCard(name: string, price: string, url: string) {
  return html`<a href="${url}" target="_blank" rel="noopener" class="group rounded-xl border border-slate-700/50 bg-slate-950/60 p-5 transition hover:border-emerald-600/60 hover:bg-slate-900/60">
    <div class="flex items-center justify-between gap-3">
      <h3 class="font-mono text-sm font-semibold text-white">${name}</h3>
      <svg class="h-4 w-4 text-slate-500 transition group-hover:text-emerald-300" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M7 17L17 7M8 7h9v9" /></svg>
    </div>
    <p class="mt-3 text-sm text-slate-400">${price}</p>
    <p class="mt-4 text-xs font-medium text-emerald-300">Open Hashscan transaction</p>
  </a>`;
}

function SdkSection() {
  return html`<section class="bg-slate-950">
    <div class="mx-auto max-w-6xl px-6 py-16 sm:px-8 lg:px-12">
      <div class="grid gap-10 lg:grid-cols-[0.9fr_1.1fr]">
        <div class="min-w-0">
          <h2 class="text-3xl font-bold tracking-tight text-white">The product is the SDK; the marketplace is the proof</h2>
          <p class="mt-4 leading-7 text-slate-400">
            <code class="rounded bg-slate-800 px-1.5 py-0.5 text-sm text-emerald-300">@agentbadge/x402-hedera</code>
            is a workspace package in this repository. It is intentionally small: merchant middleware, payer client,
            typed configuration and errors. It is not presented as npm-published yet — judges evaluate the source directly.
          </p>
        </div>
        <div class="min-w-0 rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h3 class="font-semibold text-white">Five-minute reproduction</h3>
          <pre class="mt-4 overflow-x-auto rounded-lg bg-slate-950 p-4 text-sm leading-7 text-slate-300"><code>git clone https://github.com/spreadzp/agentbadge.git
cd agentbadge/examples/hedera-agent-buyer
bun install
bun run inspect   # zero-key 402 probe
cp .env.example .env
# add a free portal.hedera.com testnet key
bun run buy       # real HBAR testnet payment</code></pre>
        </div>
      </div>
    </div>
  </section>`;
}

function FooterCta() {
  return html`<section class="border-t border-slate-800 bg-slate-950">
    <div class="mx-auto max-w-4xl px-6 py-16 text-center sm:px-8 lg:px-12">
      <h2 class="text-3xl font-bold tracking-tight text-white">Start with the zero-key probe</h2>
      <p class="mt-4 text-slate-400">If the 402 response is machine-readable and the Hashscan transaction is yours, the core claim is proven.</p>
      <div class="mt-8 flex flex-wrap justify-center gap-4">
        <a href="${BUYER_URL}" target="_blank" rel="noopener" class="rounded-lg bg-emerald-500 px-6 py-3 text-sm font-semibold text-emerald-950 transition hover:bg-emerald-400">Run the judge quickstart</a>
        <a href="#api" class="rounded-lg border border-slate-600 px-6 py-3 text-sm font-semibold text-slate-200 transition hover:border-slate-400">Inspect the API surface</a>
      </div>
      <p class="mt-8 text-xs leading-5 text-slate-500">Testnet only. No custody. Facilitator trust is explicit. Workspace package — not yet npm-published.</p>
    </div>
  </section>`;
}
