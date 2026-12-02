/**
 * SLICE-240-3: measurement → EvidenceRef adapters. Canonical validation uses
 * the real process-contracts zod schema source (read-only conformance import);
 * runtime production code keeps the server mirror boundary from D-235-12.
 */
import { describe, expect, it } from "vitest";
import {
  buildEconomicEvent,
  EvidenceRefWriteSchema,
} from "@agentbadge/econ-events";
import { EvidenceRefSchema as ProcessContractsEvidenceRefSchema } from "../../../../packages/process-contracts/src/v1/evidence-ref.ts";

import {
  MEASUREMENT_EVIDENCE_UNSUPPORTED_PROPERTY,
  MeasurementEvidenceError,
  measurementEvidenceRootOf,
  measurementToEvidenceRef,
  toEconEvidenceRef,
} from "../../src/server/lib/process/measurement/evidence";
import { measurementArtifactHash } from "../../src/server/lib/process/measurement/canonical";
import type { MeasurementObservationInput } from "../../src/server/lib/process/measurement/types";
import {
  measurementFixture,
  signMeasurement,
  unsignedMeasurement,
  type MeasurementFixture,
} from "./measurement-test-utils";

async function signedEvidenceFixture(
  label: string,
  property: MeasurementObservationInput["property"] = "temperature",
): Promise<{
  fixture: MeasurementFixture;
  observation: MeasurementObservationInput;
  artifactHash: string;
  artifactUri: string;
}> {
  const fixture = measurementFixture(label);
  const observation = await signMeasurement(
    unsignedMeasurement(fixture, 1, { property }),
    fixture.account,
  );
  const artifactHash = measurementArtifactHash(observation);
  return {
    fixture,
    observation,
    artifactHash,
    artifactUri: `https://agentbadge.xyz/api/v1/artifacts/${artifactHash}`,
  };
}

describe("measurementToEvidenceRef (SLICE-240-3)", () => {
  it("returns canonical ActorRef EvidenceRef valid by the real process-contracts schema", async () => {
    const ctx = await signedEvidenceFixture("canonical");
    const ref = measurementToEvidenceRef(
      ctx.observation,
      ctx.artifactHash,
      ctx.artifactUri,
    );

    const parsed = ProcessContractsEvidenceRefSchema.safeParse(ref);
    expect(parsed.success).toBe(true);
    expect(ref).toEqual({
      type: "temperature",
      hash: ctx.artifactHash,
      issuer: ctx.observation.deviceRef,
      uri: ctx.artifactUri,
    });
    expect(ref.issuer).toEqual(ctx.observation.deviceRef);
    expect(ref).not.toHaveProperty("value");
    expect(ref).not.toHaveProperty("unit");
    expect(ref).not.toHaveProperty("sequenceNumber");
  });

  it("normalizes digest case and rejects malformed artifact hashes", async () => {
    const ctx = await signedEvidenceFixture("hash-normalization");
    const upper = `0x${ctx.artifactHash.slice(2).toUpperCase()}`;
    expect(
      measurementToEvidenceRef(ctx.observation, upper, ctx.artifactUri).hash,
    ).toBe(ctx.artifactHash);
    expect(() =>
      measurementToEvidenceRef(ctx.observation, "0x1234", ctx.artifactUri),
    ).toThrow(MeasurementEvidenceError);
  });
});

describe("toEconEvidenceRef (SLICE-240-3)", () => {
  it.each(["temperature", "weight"] as const)(
    "%s evidence validates as econ-events write evidence",
    async (property) => {
      const ctx = await signedEvidenceFixture(`econ-${property}`, property);
      const result = toEconEvidenceRef(
        ctx.observation,
        ctx.artifactHash,
        ctx.artifactUri,
        ctx.fixture.registryRecord,
        { label: "calibrated reefer sensor" },
      );

      expect(result.supported).toBe(true);
      if (!result.supported) return;
      const parsed = EvidenceRefWriteSchema.safeParse(result.evidence);
      expect(parsed.success).toBe(true);
      expect(result.evidence).toEqual({
        type: property,
        hash: ctx.artifactHash,
        issuer: {
          address: ctx.fixture.account.address.toLowerCase(),
          type: "device",
          label: "calibrated reefer sensor",
        },
        uri: ctx.artifactUri,
      });

      // AC: the ref validates inside a real econ-events handoff write payload,
      // not merely as a standalone schema object. The measurement device is a
      // hop party here, so even the advisory issuer-party relation is clean.
      const event = buildEconomicEvent({
        source: "supply_chain",
        sourceId: `measurement-evidence-${property}`,
        seq: 4,
        kind: "handoff",
        actor: ctx.fixture.account.address,
        counterparty: `0x${"dd".repeat(20)}`,
        at: "2026-12-02T14:30:01.000Z",
        payload: {
          shipmentId: `measurement-evidence-${property}`,
          hopIndex: 0,
          evidence: [result.evidence],
        },
      });
      const written = (event.payload as { evidence?: unknown[] }).evidence;
      expect(written).toHaveLength(1);
      expect(written?.[0]).toMatchObject({ type: property, hash: ctx.artifactHash });
    },
  );

  it.each(["humidity", "pressure", "dimension", "other"] as const)(
    "%s is explicit canonical-only unsupported, never silently document",
    async (property) => {
      const ctx = await signedEvidenceFixture(`unsupported-${property}`, property);
      const result = toEconEvidenceRef(
        ctx.observation,
        ctx.artifactHash,
        ctx.artifactUri,
        ctx.fixture.registryRecord,
      );
      expect(result).toMatchObject({
        supported: false,
        code: MEASUREMENT_EVIDENCE_UNSUPPORTED_PROPERTY,
        property,
      });
      if (!result.supported) {
        expect(result.message).toContain("outside the econ write path");
        expect(result.message).not.toContain("document");
      }
      const canonical = measurementToEvidenceRef(
        ctx.observation,
        ctx.artifactHash,
        ctx.artifactUri,
      );
      expect(ProcessContractsEvidenceRefSchema.safeParse(canonical).success).toBe(true);
    },
  );

  it("requires the exact registered device identity", async () => {
    const ctx = await signedEvidenceFixture("device-mismatch");
    const wrong = measurementFixture("wrong-device").registryRecord;
    expect(() =>
      toEconEvidenceRef(
        ctx.observation,
        ctx.artifactHash,
        ctx.artifactUri,
        wrong,
      ),
    ).toThrow(MeasurementEvidenceError);
  });
});

describe("measurementEvidenceRootOf", () => {
  const measurementHash = `0x${"11".repeat(32)}`;
  const otherHash = `0x${"aa".repeat(32)}`;

  it("is deterministic, order-insensitive, deduped, and includes the measurement digest", () => {
    const refs = [
      { hash: otherHash },
      { hash: measurementHash },
      { hash: `0x${otherHash.slice(2).toUpperCase()}` },
    ];
    const root = measurementEvidenceRootOf(refs);
    expect(root).toEqual({
      canonicalization: "RFC8785",
      hashAlgorithm: "SHA-256",
      domainSeparator: "agentbadge.evidence-root",
      value: "0x372a9268f30b34d561b75cd63c810d56f6798417af07d2dcb67b975a92c35566",
    });
    expect(measurementEvidenceRootOf([...refs].reverse())).toEqual(root);
    expect(measurementEvidenceRootOf([{ hash: measurementHash }])).not.toEqual(root);
    expect(() => measurementEvidenceRootOf([{ hash: "0x1234" }])).toThrow(
      MeasurementEvidenceError,
    );
  });
});
