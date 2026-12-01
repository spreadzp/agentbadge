/**
 * SLICE-238-4 cases 1-2 (behavioral layer, D-238-Q3): an actor that
 * cannot be resolved must surface as UNRESOLVED/AMBIGUOUS — never as a
 * fabricated or merged ActorRef. Each case asserts its OWN status.
 */
import { describe, expect, it } from "vitest";
import { createActorResolver } from "../../../src/server/lib/process/resolver/actor-resolver";

const REG_ADDR = "0x2222222222222222222222222222222222222222";
const AGENT_1 = `eip155:1874:${REG_ADDR}:42`;
const AGENT_2 = `eip155:1874:${REG_ADDR}:77`;
const wallet = (seed: string) => `0x${seed.repeat(40)}`.slice(0, 42);
const WALLET_UNKNOWN = wallet("e");
const WALLET_TWO_AGENTS = wallet("d");

describe("negative case 1 — unknown actor is UNRESOLVED, never an ActorRef", () => {
  it("wallet absent from every rail → UNRESOLVED with no actorRef", async () => {
    const r = createActorResolver({
      actors: { getById: async () => null },
      erc8004: { get: async () => undefined, list: async () => [] },
      principals: { byId: async () => null },
    });
    const res = await r.resolveActor("supply_chain", WALLET_UNKNOWN, {
      chainId: 1874,
    });
    expect(res.status).toBe("UNRESOLVED");
    // the own-reason pin: UNRESOLVED never carries a fabricated identity
    expect(res.actorRef).toBeUndefined();
    expect(res.issues.length).toBeGreaterThan(0);
  });

  it("completely unknown source string → UNRESOLVED (not SYSTEM fallback)", async () => {
    const r = createActorResolver({});
    const res = await r.resolveActor("no-such-source", "nobody");
    expect(res.status).toBe("UNRESOLVED");
    expect(res.actorRef).toBeUndefined();
  });
});

describe("negative case 2 — conflicting refs are AMBIGUOUS, never merged", () => {
  it("one wallet owning two distinct agents → AMBIGUOUS", async () => {
    const r = createActorResolver({
      actors: { getById: async () => null },
      erc8004: {
        get: async () => undefined,
        list: async () => [
          { agentId: AGENT_1, owner: WALLET_TWO_AGENTS, status: "active" },
          { agentId: AGENT_2, owner: WALLET_TWO_AGENTS, status: "active" },
        ],
      },
    });
    const res = await r.resolveActor("supply_chain", WALLET_TWO_AGENTS, {
      chainId: 1874,
    });
    expect(res.status).toBe("AMBIGUOUS");
    // AMBIGUOUS is a refusal to pick — no actorRef, never a coin-flip merge
    expect(res.actorRef).toBeUndefined();
  });

  it("counter-check: single-owner resolution is NOT ambiguous", async () => {
    const r = createActorResolver({
      erc8004: {
        get: async () => undefined,
        list: async () => [
          { agentId: AGENT_1, owner: WALLET_TWO_AGENTS, status: "active" },
        ],
      },
    });
    const res = await r.resolveActor("supply_chain", WALLET_TWO_AGENTS, {
      chainId: 1874,
    });
    expect(res.status).toBe("RESOLVED");
    expect(res.actorRef).toBeDefined();
  });
});
