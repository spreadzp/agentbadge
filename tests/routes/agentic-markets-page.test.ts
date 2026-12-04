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
    expect(html).toContain("hashscan.io/testnet/transaction/0.0.7162784-1796325485-856761768");
  });
});
