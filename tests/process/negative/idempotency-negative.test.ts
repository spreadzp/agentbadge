/**
 * SLICE-238-4 case 5 (behavioral layer): a replayed event must be a
 * no-op, not a duplicate — at both levels that own the rule:
 *   a) projection store: same (eventId, adapter, version) → same row
 *   b) econ-events idempotency key: recomputed, never trusted from wire
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InMemoryProjectionStore } from "../../../src/server/lib/process/projections/store";
import type { ProcessEventProjection } from "../../../src/server/lib/process/projections/types";
import {
  eventIdempotencyKey,
  idempotencyKeyOf,
} from "@agentbadge/econ-events";

const projection = (seq: number): ProcessEventProjection => ({
  schema: "process-event-projection/1",
  sourceEvent: {
    id: `ev:supply_chain:sh-1:${seq}`,
    source: "supply_chain",
    sourceId: "sh-1",
    seq,
    kind: "note",
    at: "2026-01-01T00:00:00.000Z",
  },
  transition: {
    fromState: "supply-chain.paid",
    toState: "supply-chain.verified",
    occurredAt: "2026-01-01T00:00:00.000Z",
  },
  actorRefs: [],
  assetRefs: [],
  evidenceRefs: [],
  mapping: { adapter: "supply-chain", version: "0.3.0", status: "SUPPORTED", issues: [] },
} as unknown as ProcessEventProjection);

describe("negative case 5 — replayed event is idempotent, never duplicated", () => {
  it("projection store: double put returns the original row, list stays 1", async () => {
    const store = new InMemoryProjectionStore();
    const first = await store.put(projection(7));
    const replay = await store.put(projection(7));
    expect(replay).toBe(first); // same row object — no rewrite
    expect((await store.list(first.eventId)).length).toBe(1);
  });

  it("econ key: a wire key that disagrees with recompute is detectable", () => {
    // the dedupe key is DERIVED — a tampered/foreign seq in the wire key
    // must not match the recomputed one
    const wireKey = "ev:supply_chain:sh-1:8"; // attacker replays seq 7 as 8
    const recomputed = eventIdempotencyKey({
      source: "supply_chain",
      sourceId: "sh-1",
      seq: 7,
    });
    expect(wireKey).not.toBe(recomputed);
    expect(recomputed).toBe(idempotencyKeyOf("supply_chain", "sh-1", 7));
  });
});

/**
 * Case 10 (behavioral part): sequence integrity at the ingest boundary.
 * TelemetryBatch contiguity is schema-level (package fixtures); the
 * ledger-side invariant is that seq is a positive integer — a replayed
 * or zero/negative seq never enters the key space. Full gap-detection
 * ingest logic is deferred (no telemetry ingest pipeline exists yet —
 * EPIC-238 current.md).
 */
import { buildEconomicEvent } from "@agentbadge/econ-events";

describe("negative case 10 — invalid seq never enters the ledger key space", () => {
  // a REAL valid event as the base (dogfood fixture), only seq varies —
  // so a rejection is provably about seq, never about shape
  const fixture = JSON.parse(
    readFileSync(`${import.meta.dirname}/../fixtures/dogfood/events.json`, "utf8"),
  )[0] as Record<string, unknown> & { seq: number };
  const base = {
    source: fixture.source as string,
    sourceId: fixture.sourceId as string,
    kind: fixture.kind as string,
    actor: fixture.actor as string,
    at: fixture.at as string,
    payload: fixture.payload,
  };
  it.each([0, -1, 2.5, NaN])("seq %s is rejected at build time", (seq) => {
    expect(() => buildEconomicEvent({ ...base, seq })).toThrow();
  });
  it("counter-check: the fixture's own positive seq rebuilds with derived key", () => {
    const ev = buildEconomicEvent({ ...base, seq: fixture.seq });
    expect(ev.idempotencyKey).toBe(
      `ev:${base.source}:${base.sourceId}:${fixture.seq}`,
    );
  });
});
