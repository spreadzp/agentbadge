/** SLICE-240-1 canonicalization/digest vectors. */
import { describe, expect, it } from "vitest";

import {
  jcsCanonical,
  measurementArtifactCanonicalJson,
  measurementArtifactHash,
  measurementSignablePayload,
} from "../../src/server/lib/process/measurement/canonical";
import {
  measurementFixture,
  signMeasurement,
  unsignedMeasurement,
} from "./measurement-test-utils";

describe("measurement canonicalization", () => {
  it("matches official RFC 8785 vectors byte-exact", () => {
    expect(
      jcsCanonical(JSON.parse('[56,{"d":true,"10":null,"1":[]}]')),
    ).toBe('[56,{"1":[],"10":null,"d":true}]');
    expect(
      jcsCanonical(
        JSON.parse(
          '{"peach":"This sorting order","péché":"is wrong according to French","pêche":"but canonicalization MUST","sin":"ignore locale"}',
        ),
      ),
    ).toBe(
      '{"peach":"This sorting order","péché":"is wrong according to French","pêche":"but canonicalization MUST","sin":"ignore locale"}',
    );
  });

  it("signable payload excludes signature; artifact digest input includes it", async () => {
    const fixture = measurementFixture("canonical");
    const signed = await signMeasurement(unsignedMeasurement(fixture, 1), fixture.account);
    const signable = measurementSignablePayload(signed);
    const artifactJson = measurementArtifactCanonicalJson(signed);

    expect(signable).not.toContain('"signature"');
    expect(artifactJson).toContain('"signature"');
    expect(signable).not.toBe(artifactJson);
    expect(measurementArtifactHash(signed)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(artifactJson).not.toContain("receivedAt");
  });
});
