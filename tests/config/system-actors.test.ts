/**
 * SLICE-236-1: system-actors registry — data integrity.
 * The resolution conformance (every record → ActorRef SYSTEM via the pure
 * matcher) lives in packages/process-contracts/tests/system-actors-resolution.test.ts
 * — that matcher isn't linked into the server (D-235-12), so the
 * contract-level check runs on the package side where the contract lives.
 */
import { describe, expect, it } from "vitest";
import {
  assertSystemActorsUnique,
  SYSTEM_ACTORS,
  type SystemActorRecord,
} from "../../src/config/system-actors";

describe("system-actors registry (SLICE-236-1)", () => {
  it("is non-empty and covers the audited ledger sources", () => {
    expect(SYSTEM_ACTORS.length).toBeGreaterThanOrEqual(4);
    const sources = new Set(SYSTEM_ACTORS.map((r) => r.source));
    expect(sources).toContain("board");
    expect(sources).toContain("x402");
  });

  it("every record is well-formed", () => {
    const VALID_TYPES = new Set([
      "HUMAN",
      "ORGANIZATION",
      "AI_AGENT",
      "DEVICE",
      "SERVICE",
      "SYSTEM",
    ]);
    for (const r of SYSTEM_ACTORS) {
      expect(r.source.length).toBeGreaterThan(0);
      expect(r.source).toMatch(/^[a-z0-9-]+$/);
      expect(r.rawActor.length).toBeGreaterThan(0);
      expect(VALID_TYPES.has(r.actorType)).toBe(true);
      // fixture principals use `fixture:<domain>:<role>` colon namespaces
      expect(r.principal).toMatch(/^[a-z0-9][a-z0-9:-]*[a-z0-9]$/);
      expect(r.note.length).toBeGreaterThan(10);
    }
  });

  it("production ledger actors are SYSTEM; fixture actors carry the isolation prefix", () => {
    // SLICE-241-7/F1 root-cause fix: the original SLICE-236-1 test flattened
    // every record to actorType SYSTEM — valid while the registry held only
    // platform-internal automation, but EPIC-241 deliberately adds typed
    // fixture actors (D-241-Q6). The invariant that matters is narrower:
    // production ledger actors stay SYSTEM, and synthetic fixture actors
    // are unmistakably marked so they can never pass as prod evidence.
    for (const r of SYSTEM_ACTORS) {
      const isFixture = r.rawActor.startsWith("fixture:");
      if (isFixture) {
        expect(r.principal).toBe(r.rawActor);
        expect(r.principal).toMatch(/^fixture:/);
        expect(r.note).toMatch(/synthetic|never prod/i);
      } else {
        expect(r.actorType).toBe("SYSTEM");
      }
    }
  });

  it("(source, rawActor) pairs are unique — module load asserts it", () => {
    // Import succeeded ⇒ assertSystemActorsUnique() passed at load.
    expect(() => assertSystemActorsUnique()).not.toThrow();
    const dup: SystemActorRecord = { ...SYSTEM_ACTORS[0] };
    expect(() =>
      assertSystemActorsUnique([...SYSTEM_ACTORS, dup]),
    ).toThrow(/duplicate \(source, rawActor\)/);
  });

  it("records carry no secrets or credentials", () => {
    for (const r of SYSTEM_ACTORS) {
      const blob = `${r.source}|${r.rawActor}|${r.principal}`;
      // no private keys / hex secrets / bearer material — principals are
      // human-readable names, not credentials
      expect(blob).not.toMatch(/0x[0-9a-fA-F]{32,}/);
      expect(blob).not.toMatch(/[0-9a-fA-F]{64}/);
      expect(blob).not.toMatch(/key|secret|token|password/i);
      // system actors are short literals, not addresses/ids
      expect(r.rawActor).not.toMatch(/^0x/);
      expect(r.rawActor.length).toBeLessThan(64);
    }
  });
});
