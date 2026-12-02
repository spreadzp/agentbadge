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

function state(manifest: unknown, probes: unknown[]): SourceState {
  return {
    domain: "example.com",
    scannedAt: NOW,
    snapshots: {
      x402: snap(JSON.stringify({ manifest, probes }), manifest ? 200 : 404),
    } as Record<string, ResponseSnapshot | null>,
  };
}

const attempt = (
  status: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  status,
  observedAt: NOW,
  accepts: null,
  mppQuotes: [],
  headers: {},
  ...overrides,
});

const probe = (attempts: Record<string, unknown>[]) => ({
  endpoint: "/paid",
  method: "GET",
  attempts,
  divergent: false,
  mppDivergent: false,
});

function run(manifest: unknown, probes: unknown[]) {
  return RuleEngine.run(state(manifest, probes));
}

function status(result: ReturnType<typeof run>, id: string) {
  return result.assertions.find((a) => a.rule_id === id)?.status;
}

beforeEach(() => {
  RuleEngine.reset();
});

describe("SLICE-234-44 x402 live challenge semantic rules", () => {
  it("402 + accepts + payment-required header → AB-030/031/032 VERIFIED", () => {
    const a = attempt(402, {
      accepts: [{ payTo: PAY_TO, amount: "1000" }],
      headers: { "payment-required": "b64" },
    });
    const result = run(null, [probe([a, a])]);

    expect(status(result, "AB-030")).toBe("VERIFIED");
    expect(status(result, "AB-031")).toBe("VERIFIED");
    expect(status(result, "AB-032")).toBe("VERIFIED");
  });

  it("402 + accepts only in body → AB-032 INFERRED, AB-030/031 VERIFIED", () => {
    const a = attempt(402, {
      accepts: [{ payTo: PAY_TO, amount: "1000" }],
    });
    const result = run(null, [probe([a, a])]);

    expect(status(result, "AB-030")).toBe("VERIFIED");
    expect(status(result, "AB-031")).toBe("VERIFIED");
    expect(status(result, "AB-032")).toBe("INFERRED");
  });

  it("402 without decodable payload → AB-030 VERIFIED, AB-031 INFERRED, AB-032 GAP", () => {
    const a = attempt(402);
    const result = run(null, [probe([a, a])]);

    expect(status(result, "AB-030")).toBe("VERIFIED");
    expect(status(result, "AB-031")).toBe("INFERRED");
    expect(status(result, "AB-032")).toBe("GAP");
  });

  it("manifest 200 with no probes → AB-030/031/032 GAP (manifest-only false positive closed)", () => {
    const result = run({ x402Version: 2, services: [{ path: "/paid" }] }, []);

    expect(status(result, "AB-030")).toBe("GAP");
    expect(status(result, "AB-031")).toBe("GAP");
    expect(status(result, "AB-032")).toBe("GAP");
  });

  it("probe attempts without a 402 → AB-030/031/032 GAP", () => {
    const a = attempt(200);
    const result = run(null, [probe([a, a])]);

    expect(status(result, "AB-030")).toBe("GAP");
    expect(status(result, "AB-031")).toBe("GAP");
    expect(status(result, "AB-032")).toBe("GAP");
  });

  it("semantic evidence carries outcome and detail", () => {
    const a = attempt(402, {
      accepts: [{ payTo: PAY_TO }],
      headers: { "payment-required": "b64" },
    });
    const result = run(null, [probe([a, a])]);
    const assertion = result.assertions.find((x) => x.rule_id === "AB-030")!;
    const evidence = assertion.evidence[0];

    expect(evidence.type).toBe("http");
    if (evidence.type === "http") {
      expect(evidence.semantic_outcome).toBe("found");
      expect(evidence.semantic_detail).toBeTruthy();
    }
  });
});
