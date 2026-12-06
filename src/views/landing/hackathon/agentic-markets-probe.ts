import { html } from "hono/html";

const USAGE_PATH = "/api/v1/hedera-commerce/usage/0.0.7162784%401796377525.027738784";

export function InteractiveProbeSection() {
  return html`<section id="try" class="border-y border-emerald-900/30 bg-slate-950">
    <div class="mx-auto grid max-w-6xl gap-10 px-6 py-16 sm:px-8 lg:grid-cols-[0.78fr_1.22fr] lg:px-12">
      <div>
        <h2 class="text-3xl font-bold tracking-tight text-white">Touch the payment challenge</h2>
        <p class="mt-4 leading-7 text-slate-400">
          No wallet, no account, no install. The probe and quote are free live checks; only the optional buyer
          reproduction needs a testnet key. This is the shortest way to see the machine-readable payment contract
          before trusting any screenshot.
        </p>
        <div class="mt-8 space-y-5">
          ${ProbeFact("01", "The server answers with HTTP 402 and a decodeable PAYMENT-REQUIRED header.")}
          ${ProbeFact("02", "The scan quote prices estimated rule volume before any payment happens.")}
          ${ProbeFact("03", "The usage receipt separates paid amount, completion and actual consumption.")}
        </div>
        <noscript>
          <div class="mt-8 rounded-xl border border-amber-700/40 bg-amber-950/20 p-4 text-sm leading-6 text-amber-100">
            JavaScript is disabled. Use the quickstart commands below, or open the
            <a class="underline decoration-amber-400/60 underline-offset-4" href="${USAGE_PATH}">live usage JSON</a>.
          </div>
        </noscript>
      </div>

      <div class="rounded-2xl border border-slate-700/60 bg-slate-900/80 shadow-2xl shadow-black/30">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-4">
          <h3 class="font-semibold text-white">Live verification console</h3>
          <span class="font-mono text-xs text-slate-500">same-origin · zero keys</span>
        </div>

        <div class="space-y-6 p-5 sm:p-6">
          <div class="grid gap-3 sm:grid-cols-2">
            <button id="am-probe-button" type="button" class="rounded-lg bg-emerald-500 px-4 py-3 text-sm font-semibold text-emerald-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60">
              Run zero-key probe
            </button>
            <button id="am-usage-button" type="button" class="rounded-lg border border-slate-600 px-4 py-3 text-sm font-semibold text-slate-100 transition hover:border-emerald-500/70 hover:text-white disabled:cursor-not-allowed disabled:opacity-60">
              Load verified usage receipt
            </button>
          </div>

          <form id="am-quote-form" class="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
            <fieldset>
              <legend class="text-sm font-semibold text-white">Choose scan volume, then ask for the free quote</legend>
              <div class="mt-4 grid gap-3 sm:grid-cols-3">
                ${ScopeOption("one", "One bundle", "discovery-crawling · estimated 40 rules", true)}
                ${ScopeOption("two", "Two bundles", "+ page-meta-seo · estimated 80 rules", false)}
                ${ScopeOption("full", "Full scan", "no bundle filter · estimated 160 rules", false)}
              </div>
            </fieldset>
            <div class="mt-4 flex flex-wrap items-center gap-3">
              <button id="am-quote-button" type="submit" class="rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60">
                Get free metering quote
              </button>
              <p class="text-xs leading-5 text-slate-500">The quote is volume-only; it does not scan a target and never creates a payment.</p>
            </div>
          </form>

          <div id="am-console-output" aria-live="polite" aria-busy="false" class="rounded-xl border border-slate-800 bg-slate-950/70">
            <div class="border-b border-slate-800 px-4 py-3">
              <p id="am-status-title" class="text-sm font-semibold text-slate-200">Ready for a live check</p>
              <p id="am-status-detail" class="mt-1 text-xs leading-5 text-slate-500">Choose the payment probe, a metering quote, or the public usage receipt.</p>
            </div>

            <div id="am-error" hidden role="alert" class="m-4 rounded-lg border border-red-800/60 bg-red-950/30 p-4">
              <h4 class="font-semibold text-red-200">Live check failed</h4>
              <p id="am-error-detail" class="mt-1 text-sm leading-6 text-red-100/90"></p>
            </div>

            <div id="am-probe-result" hidden class="p-4">
              <h4 class="font-semibold text-white">Decoded x402 payment requirement</h4>
              <dl class="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2">
                ${FactRow("HTTP status", "am-probe-status")}
                ${FactRow("Scheme", "am-probe-scheme")}
                ${FactRow("Network", "am-probe-network")}
                ${FactRow("Asset", "am-probe-asset")}
                ${FactRow("Amount", "am-probe-amount")}
                ${FactRow("Amount in HBAR", "am-probe-hbar")}
                ${FactRow("Pay to", "am-probe-payto")}
                ${FactRow("Fee payer", "am-probe-feepayer")}
              </dl>
              <details class="mt-4 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                <summary class="cursor-pointer text-sm font-medium text-slate-300">Raw decoded PAYMENT-REQUIRED JSON</summary>
                <pre id="am-probe-raw" class="mt-3 overflow-x-auto text-xs leading-5 text-slate-400"></pre>
              </details>
            </div>

            <div id="am-quote-result" hidden class="p-4">
              <h4 class="font-semibold text-white">Free scan-report quote</h4>
              <div class="mt-4 grid gap-4 sm:grid-cols-3">
                ${MetricBox("Estimated rules", "am-quote-units")}
                ${MetricBox("Price in tinybars", "am-quote-atomic")}
                ${MetricBox("Price in HBAR", "am-quote-hbar")}
              </div>
              <dl class="mt-5 grid gap-x-6 gap-y-3 sm:grid-cols-3">
                ${FactRow("Base fee", "am-quote-base")}
                ${FactRow("Per-rule fee", "am-quote-per-rule")}
                ${FactRow("Valid for", "am-quote-valid")}
              </dl>
              <p class="mt-4 rounded-lg border border-emerald-800/40 bg-emerald-950/20 p-3 text-sm leading-6 text-emerald-100">
                The paid endpoint must use this same amount in its payment challenge. In the verified live purchase,
                quote amount and PAYMENT-REQUIRED amount matched exactly.
              </p>
              <details class="mt-4 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                <summary class="cursor-pointer text-sm font-medium text-slate-300">Raw quote JSON</summary>
                <pre id="am-quote-raw" class="mt-3 overflow-x-auto text-xs leading-5 text-slate-400"></pre>
              </details>
            </div>

            <div id="am-usage-result" hidden class="p-4">
              <h4 class="font-semibold text-white">Receipt that confesses</h4>
              <p class="mt-2 text-sm leading-6 text-slate-400">
                This receipt does not pretend the estimate was perfect: it shows what was paid, whether the operation
                completed, what was actually consumed, and the discrepancy.
              </p>
              <div class="mt-4 grid gap-4 sm:grid-cols-4">
                ${MetricBox("Paid", "am-usage-paid")}
                ${MetricBox("Estimated", "am-usage-estimated")}
                ${MetricBox("Actual", "am-usage-actual")}
                ${MetricBox("Delta", "am-usage-delta")}
              </div>
              <dl class="mt-5 grid gap-x-6 gap-y-3 sm:grid-cols-2">
                ${FactRow("Payer", "am-usage-payer")}
                ${FactRow("Operation completed", "am-usage-completed")}
                ${FactRow("Discrepancy kind", "am-usage-kind")}
                ${FactRow("Evidence reference", "am-usage-ref")}
              </dl>
              <div class="mt-4 flex flex-wrap gap-4 text-sm">
                <a href="${USAGE_PATH}" target="_blank" rel="noopener" class="text-emerald-300 underline decoration-emerald-500/50 underline-offset-4 hover:text-emerald-200">Open raw usage JSON</a>
                <a href="https://hashscan.io/testnet/transaction/0.0.7162784-1796377525-027738784" target="_blank" rel="noopener" class="text-indigo-300 underline decoration-indigo-500/50 underline-offset-4 hover:text-indigo-200">Open settlement on Hashscan</a>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <script type="module" src="/js/agentic-markets-probe.js"></script>
  </section>`;
}

function ProbeFact(num: string, text: string) {
  return html`<div class="flex gap-3">
    <span class="font-mono text-sm font-bold text-emerald-300">${num}</span>
    <p class="text-sm leading-6 text-slate-400">${text}</p>
  </div>`;
}

function ScopeOption(value: string, label: string, hint: string, checked: boolean) {
  return html`<label class="flex cursor-pointer gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-3 transition hover:border-indigo-600/70 has-[:checked]:border-indigo-500/80 has-[:checked]:bg-indigo-950/30">
    <input type="radio" name="am-scan-scope" value="${value}" ${checked ? "checked" : ""} class="mt-1 h-4 w-4 accent-indigo-500" />
    <span>
      <span class="block text-sm font-semibold text-white">${label}</span>
      <span class="mt-1 block text-xs leading-5 text-slate-500">${hint}</span>
    </span>
  </label>`;
}

function FactRow(label: string, id: string) {
  return html`<div class="min-w-0">
    <dt class="text-xs text-slate-500">${label}</dt>
    <dd id="${id}" class="mt-1 break-words font-mono text-sm text-slate-200">—</dd>
  </div>`;
}

function MetricBox(label: string, id: string) {
  return html`<div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
    <p class="text-xs text-slate-500">${label}</p>
    <p id="${id}" class="mt-2 break-words font-mono text-lg font-semibold text-white">—</p>
  </div>`;
}
