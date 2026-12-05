import { describe, expect, it, vi } from "vitest";
import { createDatabase } from "@agentbadge/database";
import { createShipment, shipmentState } from "../../src/server/lib/econ-ledger/supply-chain/shipment";
import { appendEvent, SHIPMENT_SOURCE } from "../../src/server/lib/econ-ledger/supply-chain/state";
import { shipmentReplay } from "../../src/server/lib/econ-ledger/supply-chain/replay";
import {
  parseQualityGateTerms,
  QualityGateTermsSchema,
  type QualityGateTerms,
} from "../../src/server/lib/econ-ledger/supply-chain/quality-gate-terms";
import type { HopSpec, ShipmentSpec } from "../../src/server/lib/econ-ledger/supply-chain/types";

const CLIENT = `0x${"aa".repeat(20)}` as `0x${string}`;
const CARRIER = `0x${"bb".repeat(20)}` as `0x${string}`;
const HOPS: HopSpec[] = [{ receiver: CARRIER, amountUsdc: "10" }];

const VALID_POLICY: QualityGateTerms = {
  enabled: true,
  rulesVersion: "sc-quality-gate/1",
  requiredEvidence: ["temperature"],
  measurementRequirements: [
    {
      property: "temperature",
      unit: "C",
      min: "-25",
      max: "8",
      minTrustLevel: "SIGNED_DEVICE",
      onViolation: "reject",
    },
  ],
  holdPolicy: { recheckMs: 60_000, maxHoldMs: 86_400_000 },
  disputePolicy: { ttlSec: 604_800 },
};

function deps() {
  return { ledger: createDatabase({ enabled: false }).econLedger };
}

describe("terms.qualityGate strict schema (SLICE-244-1)", () => {
  it("accepts the documented bounded policy shape", () => {
    expect(parseQualityGateTerms(VALID_POLICY)).toEqual(VALID_POLICY);
    expect(QualityGateTermsSchema.safeParse(VALID_POLICY).success).toBe(true);
  });

  it("allows onViolation to be omitted for the core dispute default", () => {
    const requirement = { ...VALID_POLICY.measurementRequirements[0] };
    delete requirement.onViolation;
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        measurementRequirements: [requirement],
      }).success,
    ).toBe(true);
  });

  it("rejects unknown fields at every strict object level", () => {
    expect(QualityGateTermsSchema.safeParse({ ...VALID_POLICY, unexpected: true }).success).toBe(false);
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        measurementRequirements: [{ ...VALID_POLICY.measurementRequirements[0], unexpected: true }],
      }).success,
    ).toBe(false);
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        holdPolicy: { ...VALID_POLICY.holdPolicy, unexpected: true },
      }).success,
    ).toBe(false);
  });

  it("decimal measurement bounds must be strings, never numbers", () => {
    for (const key of ["min", "max"] as const) {
      const req = { ...VALID_POLICY.measurementRequirements[0], [key]: 8 };
      expect(
        QualityGateTermsSchema.safeParse({
          ...VALID_POLICY,
          measurementRequirements: [req],
        }).success,
      ).toBe(false);
    }
  });

  it("bounds arrays, ranges, trust levels and violation actions", () => {
    expect(
      QualityGateTermsSchema.safeParse({ ...VALID_POLICY, requiredEvidence: [] }).success,
    ).toBe(false);
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        measurementRequirements: [{ ...VALID_POLICY.measurementRequirements[0], minTrustLevel: "TRUST_ME" }],
      }).success,
    ).toBe(false);
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        measurementRequirements: [{ ...VALID_POLICY.measurementRequirements[0], onViolation: "ignore" }],
      }).success,
    ).toBe(false);
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        holdPolicy: { recheckMs: 60_000, maxHoldMs: 30_000 },
      }).success,
    ).toBe(false);
    expect(
      QualityGateTermsSchema.safeParse({
        ...VALID_POLICY,
        measurementRequirements: [{ ...VALID_POLICY.measurementRequirements[0], min: "8.0000000000000001", max: "8" }],
      }).success,
    ).toBe(false);
  });

  it("absent qualityGate keeps the legacy shipment path", async () => {
    const d = deps();
    const spec: ShipmentSpec = { shipmentId: "shp-qg-absent", client: CLIENT, hops: HOPS };
    await createShipment(spec, d);
    const st = await shipmentState(d.ledger, spec.shipmentId);
    const offer = st.events.find((e) => e.kind === "work_offer");
    const terms = (offer?.payload as { terms?: Record<string, unknown> }).terms;
    expect(terms).toBeDefined();
    expect("qualityGate" in (terms ?? {})).toBe(false);
  });

  it("valid qualityGate is carried verbatim into the canonical offer terms", async () => {
    const d = deps();
    const spec: ShipmentSpec = {
      shipmentId: "shp-qg-valid",
      client: CLIENT,
      hops: HOPS,
      qualityGate: VALID_POLICY,
    };
    await createShipment(spec, d);
    const st = await shipmentState(d.ledger, spec.shipmentId);
    const offer = st.events.find((e) => e.kind === "work_offer");
    const terms = (offer?.payload as { terms?: { qualityGate?: unknown } }).terms;
    expect(terms?.qualityGate).toEqual(VALID_POLICY);
    expect(st.qualityGate).toEqual(VALID_POLICY);
    expect(st.qualityGateError).toBeUndefined();
  });

  it("canonical-offer reader fails closed on malformed qualityGate", async () => {
    const d = deps();
    const malformed = {
      ...VALID_POLICY,
      measurementRequirements: [{ ...VALID_POLICY.measurementRequirements[0], max: 8 }],
    };
    await appendEvent(d.ledger, {
      source: SHIPMENT_SOURCE,
      sourceId: "shp-qg-reader",
      seq: 1,
      kind: "work_offer",
      actor: CLIENT,
      counterparty: CARRIER,
      amountUsdc: "10",
      at: new Date().toISOString(),
      payload: {
        taskRef: "shp-qg-reader",
        budgetUsdc: "10",
        terms: {
          shipmentId: "shp-qg-reader",
          hopCount: 1,
          hops: [{ hopIndex: 0, receiver: CARRIER, amountUsdc: "10" }],
          qualityGate: malformed,
        },
      },
    });
    const st = await shipmentState(d.ledger, "shp-qg-reader");
    expect(st.qualityGate).toBeUndefined();
    expect(st.qualityGateError).toBe("invalid terms.qualityGate");
    expect(await shipmentReplay(d.ledger, "shp-qg-reader")).toBeNull();
  });

  it("malformed enabled qualityGate fails offer validation before executor/job creation", async () => {
    const d = deps();
    const executor = { createJob: vi.fn(), settle: vi.fn() };
    const spec = {
      shipmentId: "shp-qg-malformed",
      client: CLIENT,
      hops: HOPS,
      qualityGate: {
        ...VALID_POLICY,
        measurementRequirements: [{ ...VALID_POLICY.measurementRequirements[0], max: 8 }],
      },
    } as unknown as ShipmentSpec;
    await expect(createShipment(spec, { ...d, executor })).rejects.toThrow(/qualityGate/i);
    expect(executor.createJob).not.toHaveBeenCalled();
    const st = await shipmentState(d.ledger, "shp-qg-malformed");
    expect(st.events).toHaveLength(0);
  });
});
