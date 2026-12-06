/** SLICE-244-3 §3 golden: custody window derivation from canonical events. */
import { describe, expect, it } from "vitest";

import { assembleEvidence } from "../../src/server/lib/process/evidence-assembler/assemble";
import { baseArgs, EVAL_AT, setupProvider } from "./evidence-assembler-pipeline-test-utils";

describe("assembleEvidence custody derivation", () => {
  it("custody derivation: canonical handoff events define the window — caller-supplied window cannot narrow it", async () => {
    const provider = setupProvider();
    const args = {
      ...baseArgs(provider),
      window: { fromMs: Date.parse("2026-12-02T11:00:00.000Z"), toMs: Date.parse("2026-12-02T12:00:00.000Z") },
    };
    const r = await assembleEvidence(args);
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(1);
    expect(r.custodyWindow).toMatchObject({
      from: "2026-12-02T10:00:00.000Z",
      to: EVAL_AT,
    });
  });

  it("custody derivation: completed hop closes at the next handoff, not at evaluationAt", async () => {
    const provider = setupProvider({
      observedAt: "2026-12-02T12:30:00.000Z",
      receivedAt: "2026-12-02T12:30:01.000Z",
    });
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_h1", eventSeq: 8, eventType: "handoff", hopIndex: 1, serverAppendAt: "2026-12-02T12:00:00.000Z" },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(0);
    expect(r.partitionCounts.outside_window).toBe(1);
    expect(r.custodyWindow?.to).toBe("2026-12-02T12:00:00.000Z");
  });

  it("custody derivation: missing canonical handoff dependency is a retryable abort, never a partial evaluation", async () => {
    const provider = setupProvider();
    provider.setEvents([]);
    const r = await assembleEvidence(baseArgs(provider));
    expect(r.kind).toBe("retryable_abort");
  });

  it("custody derivation: non-monotonic handoff serverAppendAt is terminal integrity error", async () => {
    const provider = setupProvider();
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T12:00:00.000Z" },
      { eventId: "ev_h1", eventSeq: 8, eventType: "handoff", hopIndex: 1, serverAppendAt: "2026-12-02T10:00:00.000Z" },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    expect(r.kind).toBe("terminal_error");
  });

  it("custody derivation: pay events are not custody boundaries", async () => {
    const provider = setupProvider({
      observedAt: "2026-12-02T12:30:00.000Z",
      receivedAt: "2026-12-02T12:30:01.000Z",
    });
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_pay0", eventSeq: 5, eventType: "pay", hopIndex: 0, serverAppendAt: "2026-12-02T12:00:00.000Z" },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(1);
    expect(r.custodyWindow?.to).toBe(EVAL_AT);
  });
});
