/** SLICE-244-3 §9/§6/§10 golden: pipeline orchestration — GateInput assembly,
 *  core schema validation, digest stability, revocation overlay, dispute facts. */
import { describe, expect, it } from "vitest";

import { assembleEvidence } from "../../src/server/lib/process/evidence-assembler/assemble";
import { InMemoryEvidenceProvider } from "../../src/server/lib/process/evidence-assembler/provider";
import { jcsCanonical, keccak256Hex } from "../../src/server/lib/process/measurement/canonical";

const DEVICE_REF = jcsCanonical({ type: "DEVICE", externalReferences: [{ namespace: "n", referenceType: "eip155:1", value: "0xaaa" }] });
const OBS = {
  schema: "measurement-observation/1",
  subjectAssetRef: { type: "ASSET", externalReferences: [{ namespace: "n", referenceType: "serial", value: "a" }] },
  deviceRef: { type: "DEVICE", externalReferences: [{ namespace: "n", referenceType: "eip155:1", value: "0xaaa" }] },
  property: "temperature",
  value: "-2.500",
  unit: "Cel",
  observedAt: "2026-12-02T10:30:00.000Z",
  sequenceNumber: 1,
  signature: "0xsig",
};
const EVAL_AT = "2026-12-02T15:00:00.000Z";

function setupProvider(options: { observedAt?: string; receivedAt?: string } = {}) {
  const observedAt = options.observedAt ?? "2026-12-02T10:30:00.000Z";
  const receivedAt = options.receivedAt ?? "2026-12-02T10:30:01.000Z";
  const observation = { ...OBS, observedAt };
  const digest = keccak256Hex(jcsCanonical(observation));
  const provider = new InMemoryEvidenceProvider();
  provider.addRow({
    ingestId: "mi_1",
    ingestSeq: 10n,
    status: "ACCEPTED",
    canonicalDeviceRef: DEVICE_REF,
    rowProperty: "temperature",
    artifactDigest: digest,
    observedAt,
    receivedAt,
    signatureVerdict: "VALID",
    bindingVerdict: "VALID",
    temporalVerdict: "VALID",
    assessedTrustLevel: "SIGNED_DEVICE",
  });
  provider.addArtifact(digest, jcsCanonical(observation), digest);
  provider.setEvents([
    { eventId: "ev_h0", eventSeq: 4, eventType: "handoff", hopIndex: 0, serverAppendAt: "2026-12-02T10:00:00.000Z" },
  ]);
  provider.setRegistry({
    bindings: [{
      bindingId: "b_1",
      canonicalDeviceRef: DEVICE_REF,
      scopeKind: "shipment",
      scopeRef: "shipment-1",
      validFrom: "2026-12-02T10:00:00.000Z",
      validTo: null,
      registryVersion: 1n,
    }],
    revocations: [],
  });
  return provider;
}

function baseArgs(provider: InMemoryEvidenceProvider) {
  return {
    provider,
    shipmentId: "shipment-1",
    hopIndex: 0,
    eventLogHeadSeq: 10,
    ingestWatermarkSeq: 100n,
    registryVersion: 1n,
    policyDigest: "0xpolicy",
    assemblerVersion: "assembler/1",
    configVersion: "config/1",
    evaluationAt: EVAL_AT,
    shipmentScope: { kind: "shipment" as const, ref: "shipment-1" },
    subject: { subjectType: "shipment", subjectId: "shipment-1" },
    policy: {
      policyVersion: "pol/1",
      rulesVersion: "rules/1",
      constraints: [{
        constraintId: "c_temp",
        dimension: "temperature",
        property: "temperature",
        unit: "Cel",
        min: "-5",
        max: "0",
        requiredVerifications: ["integrity" as const, "source_trust" as const],
        onViolation: "reject" as const,
      }],
      requiredDimensions: ["temperature"],
    },
    nodeSkewBoundMs: 5_000,
  };
}

describe("assembleEvidence pipeline", () => {
  it("happy path: row resolves into a core-schema-valid measurement; method is constant unreported", async () => {
    const r = await assembleEvidence(baseArgs(setupProvider()));
    expect(r.kind).toBe("assembled");
    if (r.kind !== "assembled") return;
    expect(r.gateInput.measurements).toHaveLength(1);
    const m = r.gateInput.measurements[0]!;
    // core schema normalizes decimals to canonical form (-2.500 → -2.5)
    expect(m.value).toBe("-2.5");
    expect(m.unit).toBe("Cel");
    expect(m.method).toBe("unreported");
    expect(m.subjectId).toBe("shipment-1");
    expect(r.gateInput.unresolvedEvidence).toEqual([]);
    expect(r.coreSchemaValid).toBe(true);
  });


  it("A11: asset-scope binding conflicts with artifact subjectAssetRef → quarantined binding_asset_mismatch, zero power", async () => {
    const provider = setupProvider();
    const foreignAssetScopeRef = jcsCanonical({
      type: "ASSET",
      externalReferences: [{ namespace: "n", referenceType: "serial", value: "foreign" }],
    });
    provider.setRegistry({
      bindings: [{
        bindingId: "b_asset", canonicalDeviceRef: DEVICE_REF, scopeKind: "asset", scopeRef: foreignAssetScopeRef,
        validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 1n,
      }],
      revocations: [],
    });
    const args = {
      ...baseArgs(provider),
      shipmentScope: { kind: "asset" as const, ref: foreignAssetScopeRef },
    };
    const r = await assembleEvidence(args);
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(0);
    expect(r.gateInput.unresolvedEvidence).toHaveLength(0);
    expect(r.partitionCounts.included).toBe(0);
    expect(r.partitionCounts.quarantined).toBe(1);
    expect(r.quarantinedReasonCounts?.binding_asset_mismatch).toBe(1);
  });

  it("A11 positive control: matching asset scope keeps the measurement in the authoritative universe", async () => {
    const provider = setupProvider();
    const assetScopeRef = jcsCanonical(OBS.subjectAssetRef);
    provider.setRegistry({
      bindings: [{
        bindingId: "b_asset", canonicalDeviceRef: DEVICE_REF, scopeKind: "asset", scopeRef: assetScopeRef,
        validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 1n,
      }],
      revocations: [],
    });
    const args = {
      ...baseArgs(provider),
      shipmentScope: { kind: "asset" as const, ref: assetScopeRef },
    };
    const r = await assembleEvidence(args);
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(1);
    expect(r.quarantinedReasonCounts?.binding_asset_mismatch ?? 0).toBe(0);
  });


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

  it("digest stability: identical snapshot inputs → bit-for-bit identical GateInput digest", async () => {
    const a = await assembleEvidence(baseArgs(setupProvider()));
    const b = await assembleEvidence(baseArgs(setupProvider()));
    if (a.kind !== "assembled" || b.kind !== "assembled") throw new Error("expected assembled");
    expect(a.gateInputDigest).toBe(b.gateInputDigest);
    expect(a.gateInputDigest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.candidateDigest).toBe(b.candidateDigest);
  });


  it("CAS fingerprint §12/A14: exact registry id+version set covers candidate bound devices only", async () => {
    const provider = setupProvider();
    provider.addRow({
      ingestId: "mi_foreign", ingestSeq: 11n, status: "ACCEPTED", canonicalDeviceRef: "foreign-device",
      rowProperty: "temperature", artifactDigest: null,
      observedAt: "2026-12-02T10:31:00.000Z", receivedAt: "2026-12-02T10:31:01.000Z",
      signatureVerdict: "VALID", bindingVerdict: "VALID", temporalVerdict: "VALID",
      assessedTrustLevel: "SIGNED_DEVICE",
    });
    provider.setRegistry({
      bindings: [
        {
          bindingId: "b_1", canonicalDeviceRef: DEVICE_REF, scopeKind: "shipment", scopeRef: "shipment-1",
          validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 1n,
        },
        {
          bindingId: "b_foreign", canonicalDeviceRef: "foreign-device", scopeKind: "shipment", scopeRef: "other-shipment",
          validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 2n,
        },
      ],
      revocations: [],
    });
    const args = { ...baseArgs(provider), registryVersion: 2n };
    const r = await assembleEvidence(args);
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.registryFingerprint.registryVersion).toBe("2");
    expect(r.registryFingerprint.deviceRefs).toEqual([DEVICE_REF]);
    expect(r.registryFingerprint.records).toEqual([
      { recordKind: "binding", recordId: "b_1", registryVersion: "1" },
    ]);
    expect(r.registryFingerprint.digest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("artifact_missing row lands in unresolvedEvidence — never in measurements", async () => {
    const provider = setupProvider();
    provider.addRow({
      ingestId: "mi_2", ingestSeq: 11n, status: "ACCEPTED", canonicalDeviceRef: DEVICE_REF,
      rowProperty: "temperature", artifactDigest: "0xmissing",
      observedAt: "2026-12-02T10:31:00.000Z", receivedAt: "2026-12-02T10:31:01.000Z",
      signatureVerdict: "VALID", bindingVerdict: "VALID", temporalVerdict: "VALID",
      assessedTrustLevel: "SIGNED_DEVICE",
    });
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(1);
    expect(r.gateInput.unresolvedEvidence).toHaveLength(1);
    expect(r.gateInput.unresolvedEvidence[0]!.reason).toBe("artifact_missing");
    expect(r.gateInput.unresolvedEvidence[0]!.unresolvedId).toBe("unres:mi_2:artifact_missing");
  });

  it("temporal inconsistency within node-skew bound → retryable abort, not a decision", async () => {
    const provider = setupProvider();
    const args = { ...baseArgs(provider), evaluationAt: "2026-12-02T10:30:00.000Z" };
    // row receivedAt 10:30:01 is 1000ms beyond evaluationAt — inside the 5s bound
    const r = await assembleEvidence(args);
    expect(r.kind).toBe("retryable_abort");
  });

  it("temporal inconsistency beyond the bound → terminal ops error", async () => {
    const provider = setupProvider();
    const args = { ...baseArgs(provider), evaluationAt: "2026-12-02T10:29:00.000Z" };
    // receivedAt 10:30:01 is 61s beyond evaluationAt — way past the 5s bound
    const r = await assembleEvidence(args);
    expect(r.kind).toBe("terminal_error");
  });

  it("provider failure → retryable abort, never a gate decision", async () => {
    const provider = setupProvider();
    provider.failNext("db connection reset");
    const r = await assembleEvidence(baseArgs(provider));
    expect(r.kind).toBe("retryable_abort");
  });

  it("revocation overlay: compromise covering receivedAt downgrades to source_trust=failed — observedAt irrelevant (A4)", async () => {
    const provider = setupProvider();
    provider.setRegistry({
      bindings: [{
        bindingId: "b_1", canonicalDeviceRef: DEVICE_REF, scopeKind: "shipment", scopeRef: "shipment-1",
        validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 1n,
      }],
      revocations: [{
        revocationId: "rev_1", canonicalDeviceRef: DEVICE_REF, kind: "compromise",
        // window starts AFTER observedAt but BEFORE receivedAt — the row is
        // downgraded because matching is against server receivedAt only
        effectiveFrom: "2026-12-02T10:30:00.500Z", effectiveTo: null, registryVersion: 1n,
      }],
    });
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    expect(r.gateInput.measurements).toHaveLength(1);
    const trustFact = r.gateInput.verificationFacts.find((f) => f.kind === "source_trust");
    expect(trustFact?.outcome).toBe("failed");
  });

  it("compromise covering only observedAt but not receivedAt does NOT downgrade (A4)", async () => {
    const provider = setupProvider();
    provider.setRegistry({
      bindings: [{
        bindingId: "b_1", canonicalDeviceRef: DEVICE_REF, scopeKind: "shipment", scopeRef: "shipment-1",
        validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 1n,
      }],
      revocations: [{
        revocationId: "rev_1", canonicalDeviceRef: DEVICE_REF, kind: "compromise",
        effectiveFrom: "2026-12-02T10:29:00.000Z", effectiveTo: "2026-12-02T10:30:00.500Z",
        registryVersion: 1n,
      }],
    });
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    const trustFact = r.gateInput.verificationFacts.find((f) => f.kind === "source_trust");
    expect(trustFact?.outcome).toBe("verified");
  });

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

  it("decommission revocation is non-retroactive — rows received before it keep trust", async () => {
    const provider = setupProvider();
    provider.setRegistry({
      bindings: [{
        bindingId: "b_1", canonicalDeviceRef: DEVICE_REF, scopeKind: "shipment", scopeRef: "shipment-1",
        validFrom: "2026-12-02T10:00:00.000Z", validTo: null, registryVersion: 1n,
      }],
      revocations: [{
        revocationId: "rev_d", canonicalDeviceRef: DEVICE_REF, kind: "decommission",
        effectiveFrom: "2026-12-02T12:00:00.000Z", effectiveTo: null, registryVersion: 1n,
      }],
    });
    const r = await assembleEvidence(baseArgs(provider));
    if (r.kind !== "assembled") throw new Error("expected assembled");
    const trustFact = r.gateInput.verificationFacts.find((f) => f.kind === "source_trust");
    expect(trustFact?.outcome).toBe("verified");
  });
});
