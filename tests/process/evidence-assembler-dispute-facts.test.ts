/** SLICE-244-3 §10 golden: canonical dispute openings and A17 manual-ops exits. */
import { describe, expect, it } from "vitest";

import { assembleEvidence } from "../../src/server/lib/process/evidence-assembler/assemble";
import { baseArgs, setupProvider } from "./evidence-assembler-pipeline-test-utils";

describe("assembleEvidence dispute facts", () => {
  it("dispute: canonical verdict slot fail → dispute fact disp:<eventId>; inconclusive opens nothing (A16)", async () => {
    const provider = setupProvider();
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_1", eventSeq: 6, eventType: "verify", serverAppendAt: "2026-12-02T11:00:00.000Z", verdictSlot: { hopIndex: 0, verdict: "fail" } },
      { eventId: "ev_2", eventSeq: 7, eventType: "verify", serverAppendAt: "2026-12-02T11:05:00.000Z", verdictSlot: { hopIndex: 0, verdict: "inconclusive" } },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.disputeFacts).toHaveLength(1);
    expect(r.gateInput.disputeFacts[0]!.disputeId).toBe("disp:ev_1");
  });


  it("A17: release_authorized resolution maps the canonical dispute to resolved without erasing the verdict reference", async () => {
    const provider = setupProvider();
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_verdict", eventSeq: 6, eventType: "verify", serverAppendAt: "2026-12-02T11:00:00.000Z", verdictSlot: { hopIndex: 0, verdict: "fail" } },
      {
        eventId: "ev_resolution", eventSeq: 7, eventType: "manual_ops_resolution", serverAppendAt: "2026-12-02T12:00:00.000Z",
        resolutionSlot: { resolutionId: "res_1", disputeId: "disp:ev_verdict", hopIndex: 0, outcome: "release_authorized" },
      },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.disputeFacts).toHaveLength(1);
    expect(r.gateInput.disputeFacts[0]).toMatchObject({
      disputeId: "disp:ev_verdict",
      status: "resolved",
      resolutionRef: "res_1",
    });
    expect(r.disputeResolutionFacts).toEqual([
      { resolutionId: "res_1", disputeId: "disp:ev_verdict", hopIndex: 0, outcome: "release_authorized" },
    ]);
  });

  it("A17: duplicate resolution facts for one dispute are terminal corruption, never silent choice", async () => {
    const provider = setupProvider();
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_verdict", eventSeq: 6, eventType: "verify", serverAppendAt: "2026-12-02T11:00:00.000Z", verdictSlot: { hopIndex: 0, verdict: "fail" } },
      { eventId: "ev_res1", eventSeq: 7, eventType: "manual_ops_resolution", serverAppendAt: "2026-12-02T12:00:00.000Z", resolutionSlot: { resolutionId: "res_1", disputeId: "disp:ev_verdict", hopIndex: 0, outcome: "reject_confirmed" } },
      { eventId: "ev_res2", eventSeq: 8, eventType: "manual_ops_resolution", serverAppendAt: "2026-12-02T12:05:00.000Z", resolutionSlot: { resolutionId: "res_2", disputeId: "disp:ev_verdict", hopIndex: 0, outcome: "returned_to_evaluation" } },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    expect(r.kind).toBe("terminal_error");
  });

  it("A17: resolution whose verdict dependency is not visible is a retryable causal abort", async () => {
    const provider = setupProvider();
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_res1", eventSeq: 7, eventType: "manual_ops_resolution", serverAppendAt: "2026-12-02T12:00:00.000Z", resolutionSlot: { resolutionId: "res_1", disputeId: "disp:missing_verdict", hopIndex: 0, outcome: "release_authorized" } },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    expect(r.kind).toBe("retryable_abort");
  });

  it("A17: outcome outside the closed enum is terminal input corruption", async () => {
    const provider = setupProvider();
    provider.setEvents([
      { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
      { eventId: "ev_verdict", eventSeq: 6, eventType: "verify", serverAppendAt: "2026-12-02T11:00:00.000Z", verdictSlot: { hopIndex: 0, verdict: "fail" } },
      { eventId: "ev_res1", eventSeq: 7, eventType: "manual_ops_resolution", serverAppendAt: "2026-12-02T12:00:00.000Z", resolutionSlot: { resolutionId: "res_1", disputeId: "disp:ev_verdict", hopIndex: 0, outcome: "quality_confirmed" } },
    ]);
    const r = await assembleEvidence(baseArgs(provider));
    expect(r.kind).toBe("terminal_error");
  });
});
