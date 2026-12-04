const $ = (id) => document.getElementById(id);

const PING_PATH = "/api/v1/hedera-commerce/ping-paid";
const QUOTE_PATH = "/api/v1/hedera-commerce/scan-report/quote";
const USAGE_PATH = "/api/v1/hedera-commerce/usage/0.0.7162784%401796377525.027738784";

const controls = [
  $("am-probe-button"),
  $("am-usage-button"),
  $("am-quote-button"),
].filter(Boolean);

const panels = [
  $("am-probe-result"),
  $("am-quote-result"),
  $("am-usage-result"),
].filter(Boolean);

function setText(id, value) {
  const el = $(id);
  if (el) el.textContent = value == null || value === "" ? "—" : String(value);
}

function setStatus(title, detail, busy = false) {
  setText("am-status-title", title);
  setText("am-status-detail", detail);
  const output = $("am-console-output");
  if (output) output.setAttribute("aria-busy", busy ? "true" : "false");
  for (const control of controls) control.disabled = busy;
}

function hideError() {
  const error = $("am-error");
  if (error) error.hidden = true;
}

function showPanel(panel) {
  hideError();
  for (const item of panels) item.hidden = item !== panel;
  if (panel) panel.hidden = false;
}

function showError(message) {
  for (const item of panels) item.hidden = true;
  const error = $("am-error");
  if (error) error.hidden = false;
  setText("am-error-detail", message);
  setStatus("Live check failed", "Read the error below, then retry or fall back to the CLI quickstart.");
}

function decodeBase64Json(value) {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function hbarFromTinybar(atomic) {
  const amount = Number(atomic) / 100_000_000;
  if (!Number.isFinite(amount)) return "—";
  return amount.toFixed(8).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1") + " ℏ";
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { response, payload };
}

async function runProbe() {
  setStatus("Probing ping-paid", "Calling the live endpoint and waiting for HTTP 402…", true);
  try {
    const response = await fetch(PING_PATH, { headers: { accept: "application/json" } });
    if (response.status !== 402) {
      throw new Error(`Expected HTTP 402 but received ${response.status}.`);
    }
    const header = response.headers.get("payment-required");
    if (!header) throw new Error("The response did not include a PAYMENT-REQUIRED header.");

    let payload;
    try {
      payload = decodeBase64Json(header);
    } catch {
      throw new Error("PAYMENT-REQUIRED exists but could not be decoded as base64 JSON.");
    }

    const accepts = Array.isArray(payload.accepts) ? payload.accepts : [];
    const accept = accepts.find((item) => item.scheme === "exact" && item.network === "hedera:testnet" && item.asset === "0.0.0") ?? accepts[0];
    if (!accept) throw new Error("The decoded payment requirements did not contain an accepts[] entry.");

    setText("am-probe-status", `${response.status} Payment Required`);
    setText("am-probe-scheme", accept.scheme);
    setText("am-probe-network", accept.network);
    setText("am-probe-asset", accept.asset);
    setText("am-probe-amount", accept.amount);
    setText("am-probe-hbar", hbarFromTinybar(accept.amount));
    setText("am-probe-payto", accept.payTo);
    setText("am-probe-feepayer", accept.extra?.feePayer);
    setText("am-probe-raw", JSON.stringify(payload, null, 2));
    showPanel($("am-probe-result"));
    setStatus("HTTP 402 decoded", "The browser verified the exact HBAR requirement without any wallet or Hedera account.");
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    const output = $("am-console-output");
    if (output) output.setAttribute("aria-busy", "false");
    for (const control of controls) control.disabled = false;
  }
}

function bundlesForScope(scope) {
  if (scope === "one") return ["discovery-crawling"];
  if (scope === "two") return ["discovery-crawling", "page-meta-seo"];
  return undefined;
}

async function submitQuote(event) {
  event.preventDefault();
  const selected = document.querySelector('input[name="am-scan-scope"]:checked')?.value ?? "one";
  const bundles = bundlesForScope(selected);
  setStatus("Requesting free quote", "Pricing the selected rule volume before payment…", true);
  try {
    const { response, payload } = await fetchJson(QUOTE_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(bundles ? { bundles } : {}),
    });
    if (!response.ok || !payload) {
      throw new Error(`Quote endpoint returned HTTP ${response.status}.`);
    }
    setText("am-quote-units", payload.estimatedUnits);
    setText("am-quote-atomic", payload.priceAtomic);
    setText("am-quote-hbar", hbarFromTinybar(payload.priceAtomic));
    setText("am-quote-base", payload.tariff?.baseFeeAtomic);
    setText("am-quote-per-rule", payload.tariff?.perRuleFeeAtomic);
    setText("am-quote-valid", payload.validForSeconds ? `${payload.validForSeconds} seconds` : "—");
    setText("am-quote-raw", JSON.stringify(payload, null, 2));
    showPanel($("am-quote-result"));
    setStatus("Quote received", "Compare one bundle, two bundles, and full scan: the price changes before payment.");
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    const output = $("am-console-output");
    if (output) output.setAttribute("aria-busy", "false");
    for (const control of controls) control.disabled = false;
  }
}

async function loadUsage() {
  setStatus("Loading usage receipt", "Fetching the public UsageRecord for the verifier-confirmed scan…", true);
  try {
    const { response, payload } = await fetchJson(USAGE_PATH, { headers: { accept: "application/json" } });
    if (!response.ok || !payload) {
      throw new Error(`Usage endpoint returned HTTP ${response.status}.`);
    }
    setText("am-usage-paid", hbarFromTinybar(payload.paidAmountAtomic));
    setText("am-usage-estimated", payload.estimatedUnits);
    setText("am-usage-actual", payload.actualUnits ?? "null");
    setText("am-usage-delta", payload.discrepancy?.delta ?? "—");
    setText("am-usage-payer", payload.payer);
    setText("am-usage-completed", payload.opCompleted ? "true" : "false");
    setText("am-usage-kind", payload.discrepancy?.kind ?? "none");
    setText("am-usage-ref", payload.evidenceRef);
    showPanel($("am-usage-result"));
    setStatus("Usage receipt loaded", "Paid, completed and consumed are separate facts — the over-estimate is public.");
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  } finally {
    const output = $("am-console-output");
    if (output) output.setAttribute("aria-busy", "false");
    for (const control of controls) control.disabled = false;
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}

function init() {
  $("am-probe-button")?.addEventListener("click", runProbe);
  $("am-usage-button")?.addEventListener("click", loadUsage);
  $("am-quote-form")?.addEventListener("submit", submitQuote);
}
