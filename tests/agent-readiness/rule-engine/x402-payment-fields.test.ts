import { describe, it, expect, beforeEach } from "vitest";
import { RuleEngine } from "../../../src/agent-readiness/rule-engine/rule-engine";
import type { SourceState } from "../../../src/agent-readiness/scanner/source-state";
import type { ResponseSnapshot } from "../../../src/agent-readiness/scanner/snapshot";

const NOW = "2026-12-02T12:00:00.000Z";
const PAY_TO = "0xaaaabbbbccccddddeeeeffff0000111122223333";

function snap(body: string | null, status = 200): ResponseSnapshot {
  return {
    url: "https://example.com/.well-known/x402.json",
    status,
    bodyHash: "deadbeef",
    bodySize: body?.length ?? 0,
    contentType: "application/json",
    resolvedIp: "93.184.216.34",
    fetchedAt: NOW,
    fetchTimeMs: 12,
    redirectChain: [],
    body,
    headers: {},
  };
}

function state(manifest: unknown, probes: unknown[] = []): SourceState {
  return {
    domain: "example.com",
    scannedAt: NOW,
    snapshots: {
      x402: snap(JSON.stringify({ manifest, probes }), manifest ? 200 : 404),
    } as Record<string, ResponseSnapshot | null>,
  };
}

function run(manifest: unknown, probes: unknown[] = []) {
  return RuleEngine.run(state(manifest, probes));
}

function status(result: ReturnType<typeof run>, id: string) {
  return result.assertions.find((a) => a.rule_id === id)?.status;
}

function probeWithAccepts(accepts: Record<string, unknown>[]) {
  const a = {
    status: 402,
    observedAt: NOW,
    accepts,
    mppQuotes: [],
    headers: { "payment-required": "b64" },
  };
  return {
    endpoint: "/paid",
    method: "GET",
    attempts: [a, a],
    divergent: false,
    mppDivergent: false,
  };
}

beforeEach(() => {
  RuleEngine.reset();
});

describe("SLICE-234-45 x402 payment field presence rules", () => {
  it("manifest payTo, service amount and facilitator → AB-033/034/038 VERIFIED", () => {
    const result = run({
      payTo: PAY_TO,
      facilitator: "https://facilitator.example",
      services: [{ path: "/paid", amount: { asset: "USDC", price: "0.01" } }],
    });

    expect(status(result, "AB-033")).toBe("VERIFIED");
    expect(status(result, "AB-034")).toBe("VERIFIED");
    expect(status(result, "AB-038")).toBe("VERIFIED");
  });

  it("manifest 200 without payTo → AB-033 GAP", () => {
    const result = run({
      facilitator: "https://facilitator.example",
      services: [{ path: "/paid", amount: { price: "0.01" } }],
    });

    expect(status(result, "AB-033")).toBe("GAP");
  });

  it("manifest-less live accepts verify payTo/amount/facilitator but never bazaar", () => {
    const result = run(null, [
      probeWithAccepts([{
        payTo: PAY_TO,
        amount: "1000",
        facilitator: "https://facilitator.example",
        extensions: { bazaar: { discoverable: true } },
      }]),
    ]);

    expect(status(result, "AB-033")).toBe("VERIFIED");
    expect(status(result, "AB-034")).toBe("VERIFIED");
    expect(status(result, "AB-038")).toBe("VERIFIED");
    expect(status(result, "AB-036")).toBe("GAP");
    expect(status(result, "AB-037")).toBe("GAP");
  });

  it("manifest bazaar discovery metadata → AB-036/037 VERIFIED", () => {
    const result = run({
      extensions: { bazaar: { discoverable: true } },
      services: [{
        path: "/paid",
        extensions: { bazaar: { discoverable: true, category: "scan" } },
      }],
    });

    expect(status(result, "AB-036")).toBe("VERIFIED");
    expect(status(result, "AB-037")).toBe("VERIFIED");
  });

  it("missing manifest bazaar discoverable flag → AB-036 GAP", () => {
    const result = run({
      services: [{
        path: "/paid",
        extensions: { bazaar: { discoverable: true, category: "scan" } },
      }],
    });

    expect(status(result, "AB-036")).toBe("GAP");
    expect(status(result, "AB-037")).toBe("VERIFIED");
  });

  it("empty payTo is partial → AB-033 INFERRED", () => {
    const result = run({ payTo: "" });

    expect(status(result, "AB-033")).toBe("INFERRED");
  });
});
