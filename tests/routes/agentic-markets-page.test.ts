import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { hackathonRoutes } from "../../src/server/routes/pages/hackathon";

function makeApp() {
  const app = new Hono();
  app.route("/", hackathonRoutes);
  return app;
}

describe("agentic-markets hackathon page", () => {
  it("GET /hackathon/agentic-markets returns 200", async () => {
    const res = await makeApp().request("/hackathon/agentic-markets");
    expect(res.status).toBe(200);
  });

  it("renders the judge verification path", async () => {
    const html = await (await makeApp().request("/hackathon/agentic-markets")).text();
    expect(html).toContain("Agents can pay in HBAR — and the receipt confesses what happened.");
    expect(html).toContain("What a judge should verify");
    expect(html).toContain("Zero-key discovery");
    expect(html).toContain("Usage honesty");
    expect(html).toContain("/api/v1/hedera-commerce/scan-report/quote");
    expect(html).toContain("How the machine payment becomes verifiable work");
    expect(html).toContain("Agentic Markets x402 Hedera architecture");
    expect(html).toContain("Blocky402 facilitator");
    expect(html).toContain("Evidence + usage");
  });

  it("links the SDK, quickstart, pull request, and Hashscan evidence", async () => {
    const html = await (await makeApp().request("/hackathon/agentic-markets")).text();
    expect(html).toContain("packages/x402-hedera");
    expect(html).toContain("examples/hedera-agent-buyer");
    expect(html).toContain("https://github.com/spreadzp/agentbadge/pull/10");
    expect(html).toContain("https://github.com/spreadzp/agentbadge/pull/11");
    expect(html).toContain("https://github.com/spreadzp/agentbadge/pull/12");
    expect(html).toContain("https://github.com/spreadzp/agentbadge/pull/13");
    expect(html).toContain("hackathon-agentic-markets-v2");
    expect(html).toContain("AI-DISCLOSURE.md");
    expect(html).toContain("AGENTIC-MARKETS-SUBMISSION.md");
    expect(html).toContain("continuity / ship-a-feature");
    expect(html).toContain("hashscan.io/testnet/transaction/0.0.7162784-1796325485-856761768");
  });

  it("renders the browser-playable zero-key probe, quote form, and usage receipt console", async () => {
    const html = await (await makeApp().request("/hackathon/agentic-markets")).text();
    expect(html).toContain("Touch the payment challenge");
    expect(html).toContain('id="am-probe-button"');
    expect(html).toContain('id="am-quote-form"');
    expect(html).toContain('name="am-scan-scope" value="one"');
    expect(html).toContain('name="am-scan-scope" value="two"');
    expect(html).toContain('name="am-scan-scope" value="full"');
    expect(html).toContain('id="am-usage-result"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('src="/js/agentic-markets-probe.js"');
    expect(html).toContain("Receipt that confesses");
  });
});
