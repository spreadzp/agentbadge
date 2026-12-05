import { afterEach, describe, expect, it } from "vitest";
import { loadQualityGate } from "../../src/config/env/quality-gate";

const KEY = "QUALITY_GATE_ENABLED";
const saved = process.env[KEY];

afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

describe("QUALITY_GATE_ENABLED env (SLICE-244-1)", () => {
  it("defaults off when unset", () => {
    delete process.env[KEY];
    expect(loadQualityGate()).toBeUndefined();
  });

  it("is off for any value other than exact true", () => {
    for (const value of ["false", "1", "yes", "TRUE"]) {
      process.env[KEY] = value;
      expect(loadQualityGate()).toBeUndefined();
    }
  });

  it("loads an enabled section only for exact true", () => {
    process.env[KEY] = "true";
    expect(loadQualityGate()).toEqual({ enabled: true });
  });
});
