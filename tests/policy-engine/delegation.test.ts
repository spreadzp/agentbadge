/** SLICE-246-3 red: generic Delegation store, bounded resolution and provider seam. */
import { createDatabase } from "@agentbadge/database";
import { describe, expect, it } from "vitest";

import {
  DelegationCheckProvider,
  InMemoryDelegationStore,
  pickPolicyDelegationStore,
  resolveDelegation,
  type Delegation,
  type DelegationStore,
} from "../../src/server/lib/policy-engine";
import { OWNER_ACTOR, POLICY_ACTOR, POLICY_COMMAND } from "./helpers";
import type { ActorRef } from "../../src/server/lib/policy-engine";

const NOW = "2026-12-02T12:00:00.000Z";

const actor = (seed: string, type: ActorRef["type"] = "AI_AGENT"): ActorRef => ({
  type,
  externalReferences: [
    { namespace: "eip155:5042002", referenceType: "wallet", value: `0x${seed.repeat(20)}` },
  ],
});

const A = OWNER_ACTOR;
const B = POLICY_ACTOR;
const C = actor("ef");
const D = actor("aa");

const delegation = (over: Partial<Delegation> = {}): Delegation => ({
  delegationId: over.delegationId ?? "del-1",
  delegator: over.delegator ?? A,
  delegate: over.delegate ?? B,
  scope: over.scope ?? { processInstanceId: "proc-01JTEST", domain: "logistics", action: "CompleteStep", stepId: "handoff-hop-0" },
  expiresAt: over.expiresAt,
  revokedAt: over.revokedAt,
  mayRedelegate: over.mayRedelegate ?? false,
  issuedByDelegationId: over.issuedByDelegationId,
  createdAt: over.createdAt ?? NOW,
});

const required = {
  processInstanceId: "proc-01JTEST",
  domain: "logistics",
  action: "CompleteStep",
  stepId: "handoff-hop-0",
};

const storeWith = async (...rows: Delegation[]): Promise<DelegationStore> => {
  const store = new InMemoryDelegationStore();
  for (const row of rows) await store.grant(row);
  return store;
};

describe("InMemoryDelegationStore.grant", () => {
  it("accepts a valid root delegation and roundtrips by id/delegate/delegator", async () => {
    const store = new InMemoryDelegationStore();
    const row = delegation();
    await expect(store.grant(row)).resolves.toEqual(row);
    await expect(store.get(row.delegationId)).resolves.toEqual(row);
    await expect(store.listByDelegate(B)).resolves.toEqual([row]);
    await expect(store.listByDelegator(A)).resolves.toEqual([row]);
  });

  it("rejects invalid scope/expiry shape, duplicates and unknown redelegation parents", async () => {
    const store = new InMemoryDelegationStore();
    await expect(store.grant({ ...delegation(), expiresAt: "not-a-date" })).rejects.toMatchObject({ code: "delegation_invalid" });
    await expect(store.grant({ ...delegation(), scope: { action: "" } })).rejects.toMatchObject({ code: "delegation_invalid" });
    await store.grant(delegation());
    await expect(store.grant(delegation())).rejects.toMatchObject({ code: "delegation_exists" });
    await expect(
      store.grant(delegation({ delegationId: "child", delegator: B, delegate: C, issuedByDelegationId: "missing" })),
    ).rejects.toMatchObject({ code: "delegation_invalid" });
  });

  it("rejects redelegation when the parent forbids it, does not cover scope, or delegate mismatch", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: false });
    const store = await storeWith(parent);
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, issuedByDelegationId: "parent" });
    await expect(store.grant(child)).rejects.toMatchObject({ code: "delegation_invalid" });

    const store2 = await storeWith({ ...parent, mayRedelegate: true, scope: { domain: "other" } });
    await expect(store2.grant(child)).rejects.toMatchObject({ code: "delegation_invalid" });

    const store3 = await storeWith({ ...parent, mayRedelegate: true });
    await expect(
      store3.grant({ ...child, delegator: D, delegationId: "wrong-actor" }),
    ).rejects.toMatchObject({ code: "delegation_invalid" });
  });
});

describe("resolveDelegation", () => {
  it("resolves a direct active delegation", async () => {
    const store = await storeWith(delegation({ delegationId: "direct" }));
    const out = await resolveDelegation(B, required, store, { now: NOW });
    expect(out).toMatchObject({ granted: true });
    if (!("granted" in out)) throw new Error("unexpected deny");
    expect(out.chain.map((x) => x.delegation.delegationId)).toEqual(["direct"]);
    expect(out.chain[0]?.chainDepth).toBe(1);
  });

  it("resolves A→B→C when mayRedelegate and issuedByDelegationId link the chain", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: true });
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, mayRedelegate: false, issuedByDelegationId: "parent" });
    const store = await storeWith(parent, child);
    const out = await resolveDelegation(C, required, store, { now: NOW });
    expect(out).toMatchObject({ granted: true });
    if (!("granted" in out)) throw new Error("unexpected deny");
    expect(out.chain.map((x) => x.delegation.delegationId)).toEqual(["parent", "child"]);
    expect(out.chain.map((x) => x.chainDepth)).toEqual([1, 2]);
  });

  it("is non-transitive by default: B→C is invalid when parent mayRedelegate is false", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: false });
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, issuedByDelegationId: "parent" });
    const store = new InMemoryDelegationStore();
    await store.grant(parent);
    await expect(store.grant(child)).rejects.toMatchObject({ code: "delegation_invalid" });
  });

  it("revoked or expired links break the chain", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: true });
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, issuedByDelegationId: "parent" });
    const revoked = await storeWith(parent, child);
    await revoked.revoke("parent", { revokedAt: NOW });
    await expect(resolveDelegation(C, required, revoked, { now: NOW })).resolves.toMatchObject({
      denied: true,
      reason: { code: "delegation_chain_broken" },
    });

    const expiredStore = await storeWith(
      { ...parent, expiresAt: NOW },
      child,
    );
    await expect(
      resolveDelegation(C, required, expiredStore, { now: "2026-12-02T12:00:00.001Z" }),
    ).resolves.toMatchObject({ denied: true, reason: { code: "delegation_chain_broken" } });
  });

  it("resolver still rejects corrupt non-transitive redelegation rows", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: false });
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, issuedByDelegationId: "parent" });
    const store = new InMemoryDelegationStore([parent, child]);
    await expect(resolveDelegation(C, required, store, { now: NOW })).resolves.toMatchObject({
      denied: true,
      reason: { code: "delegation_chain_broken" },
    });
  });

  it("denies depth over maxDepth", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: true });
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, mayRedelegate: true, issuedByDelegationId: "parent" });
    const grandchild = delegation({ delegationId: "grandchild", delegator: C, delegate: D, issuedByDelegationId: "child" });
    const store = await storeWith(parent, child, grandchild);
    await expect(resolveDelegation(D, required, store, { now: NOW })).resolves.toMatchObject({
      denied: true,
      reason: { code: "delegation_depth_exceeded" },
    });
    await expect(resolveDelegation(D, required, store, { now: NOW, maxDepth: 3 })).resolves.toMatchObject({ granted: true });
  });

  it("detects cycles as delegation_cycle", async () => {
    const one = delegation({ delegationId: "one", delegator: A, delegate: B, mayRedelegate: true, issuedByDelegationId: "two" });
    const two = delegation({ delegationId: "two", delegator: B, delegate: A, mayRedelegate: true, issuedByDelegationId: "one" });
    const store = new InMemoryDelegationStore();
    // Constructor seeding models corrupt/legacy rows; grant itself prevents this.
    store.seed([one, two]);
    await expect(resolveDelegation(B, required, store, { now: NOW })).resolves.toMatchObject({
      denied: true,
      reason: { code: "delegation_cycle" },
    });
  });

  it("matches absent fields as wildcards, '*' only for action/domain, and exact process/step", async () => {
    const row = delegation({ delegationId: "wild", scope: { domain: "*", action: "*" } });
    const store = await storeWith(row);
    await expect(resolveDelegation(B, required, store, { now: NOW })).resolves.toMatchObject({ granted: true });
    await expect(resolveDelegation(B, { ...required, processInstanceId: "other-proc" }, store, { now: NOW })).resolves.toMatchObject({ granted: true });
    await expect(resolveDelegation(B, { ...required, stepId: "other-step" }, store, { now: NOW })).resolves.toMatchObject({ granted: true });

    const exact = await storeWith(delegation({ delegationId: "exact" }));
    await expect(resolveDelegation(B, { ...required, processInstanceId: "other" }, exact, { now: NOW })).resolves.toMatchObject({ denied: true });
    await expect(resolveDelegation(B, { ...required, stepId: "other" }, exact, { now: NOW })).resolves.toMatchObject({ denied: true });
    await expect(resolveDelegation(B, { ...required, action: "SubmitEvidence" }, exact, { now: NOW })).resolves.toMatchObject({ denied: true });
  });

  it("supports point revoke and cascade revoke of issuedBy descendants", async () => {
    const parent = delegation({ delegationId: "parent", mayRedelegate: true });
    const child = delegation({ delegationId: "child", delegator: B, delegate: C, mayRedelegate: true, issuedByDelegationId: "parent" });
    const grandchild = delegation({ delegationId: "grandchild", delegator: C, delegate: D, issuedByDelegationId: "child" });
    const point = await storeWith(parent, child, grandchild);
    await expect(point.revoke("child", { revokedAt: NOW })).resolves.toHaveLength(1);
    expect((await point.get("grandchild"))?.revokedAt).toBeUndefined();

    const cascade = await storeWith(
      { ...parent },
      { ...child },
      { ...grandchild },
    );
    const revoked = await cascade.revoke("parent", { cascade: true, revokedAt: NOW });
    expect(revoked.map((x) => x.delegationId).sort()).toEqual(["child", "grandchild", "parent"]);
    expect((await cascade.get("grandchild"))?.revokedAt).toBe(NOW);
  });
});

describe("DelegationCheckProvider", () => {
  it("allows actor==issuer without a delegation and denies a foreign actor with no chain", async () => {
    const provider = new DelegationCheckProvider(new InMemoryDelegationStore(), { now: () => NOW });
    const own = await provider.check(POLICY_COMMAND, B);
    expect(own.kind).toBe("ALLOW");
    const foreign = await provider.check(POLICY_COMMAND, A);
    expect(foreign.kind).toBe("DENY");
    expect(foreign.reasons.some((r) => r.code === "delegation_missing")).toBe(true);
  });

  it("implements the DelegationPort seam with resolved chains for a valid delegate", async () => {
    const store = await storeWith(delegation({ delegationId: "direct" }));
    const provider = new DelegationCheckProvider(store, { now: () => NOW, domain: "logistics" });
    await expect(provider.resolve(B, required)).resolves.toHaveLength(1);
    const out = await provider.check(POLICY_COMMAND, A);
    expect(out.kind).toBe("ALLOW");
    expect(out.reasons.some((r) => r.code === "delegation_valid")).toBe(true);
  });

  it("keeps looking past an unrelated chain until an issuer-rooted chain is found", async () => {
    const unrelated = delegation({ delegationId: "a-unrelated", delegator: D, delegate: B });
    const valid = delegation({ delegationId: "z-valid", delegator: A, delegate: B });
    const provider = new DelegationCheckProvider(new InMemoryDelegationStore([unrelated, valid]), {
      now: () => NOW,
      domain: "logistics",
    });
    const out = await provider.check(POLICY_COMMAND, A);
    expect(out.kind).toBe("ALLOW");
  });

  it("does not treat an unrelated root delegation as authority for the issuer", async () => {
    const unrelated = delegation({ delegationId: "unrelated", delegator: D, delegate: B });
    const provider = new DelegationCheckProvider(new InMemoryDelegationStore([unrelated]), {
      now: () => NOW,
      domain: "logistics",
    });
    const out = await provider.check(POLICY_COMMAND, A);
    expect(out.kind).toBe("DENY");
    expect(out.reasons.some((r) => r.code === "delegation_missing")).toBe(true);
  });
});


describe("database backend picker", () => {
  it("picks the package in-memory fallback and narrows rows to the policy contract", async () => {
    const db = createDatabase({ enabled: false });
    const store = pickPolicyDelegationStore(db);
    const row = delegation({ delegationId: "db-memory" });
    await store.grant(row);
    await expect(store.get(row.delegationId)).resolves.toEqual(row);
    await expect(store.listByDelegate(B)).resolves.toContainEqual(row);
  });
});
