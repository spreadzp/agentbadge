/** Shared deterministic fixtures for evidence-assembler pipeline golden tests. */
import { InMemoryEvidenceProvider } from "../../src/server/lib/process/evidence-assembler/provider";
import { jcsCanonical, keccak256Hex } from "../../src/server/lib/process/measurement/canonical";

export const DEVICE_REF = jcsCanonical({ type: "DEVICE", externalReferences: [{ namespace: "n", referenceType: "eip155:1", value: "0xaaa" }] });
export const OBS = {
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
export const EVAL_AT = "2026-12-02T15:00:00.000Z";

export function setupProvider(options: { observedAt?: string; receivedAt?: string } = {}) {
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

export function baseArgs(provider: InMemoryEvidenceProvider) {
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

