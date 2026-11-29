/**
 * SLICE-237-7: reconciliation — replay vs stored artifact over the
 * real dogfood rail. The events port patches the verify event with
 * policyRef exactly like the construction path does (the fixture
 * event lacks it — the same landmine as 237-1/2).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import type { ActorIdentityRow } from "../../src/server/lib/process/resolver/types";
import { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import { buildCandidate } from "../../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../../src/server/lib/process/commitment/digests";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import type { StateTransitionCommitment } from "../../src/server/lib/process/commitment/artifact";
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import {
  reconcileCommitment,
  reconcileCommitments,
  RECONCILE_MISMATCH,
  type ReconcileDeps,
} from "../../src/server/lib/process/commitment/reconcile";

const CHAIN = 1874;
const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";
const TEST_KEY = `0x${"11".repeat(32)}`;
const ZERO64 = `0x${"0".repeat(64)}`;
const POLICY_DEF = {
  policyId: "delivery-accept",
  version: "1",
  requiredEvidenceTypes: ["gps", "temperature", "signature"],
  allowedTransitions: ["supply-chain.paid>supply-chain.verified"],
};
const POLICY_DEF_HASH = portableDigest(
  DIGEST_DOMAIN_SEPARATORS.POLICY,
  POLICY_DEF,
).value;

const DIR = `${import.meta.dirname}/fixtures/dogfood`;
const events = JSON.parse(
  readFileSync(`${DIR}/events.json`, "utf8"),
) as EconomicEventLike[];
const verifyEvent = events.find(
  (e) => e.source === "supply_chain" && e.kind === "verify" && e.seq === 6,
)!;
const eventById = new Map(
  events.filter((e) => e.idempotencyKey).map((e) => [e.idempotencyKey!, e]),
);
// 237-10 (H-3): the accepting-verdict check re-projects what the ledger
// serves — the fixture verify ran UNDER a policy, so the SoT view
// carries policyRef (idempotencyKey unchanged → refs still resolve).
eventById.set(
  events.find((e) => e.kind === "verify" && e.seq === 6)!.idempotencyKey!,
  {
    ...events.find((e) => e.kind === "verify" && e.seq === 6)!,
    payload: {
      ...events.find((e) => e.kind === "verify" && e.seq === 6)!.payload,
      policyRef: POLICY,
    },
  },
);

const resolver = createActorResolver({
  actors: {
    getById: async (w) =>
      (new Map<string, ActorIdentityRow>(
        [ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" }]),
      )).get(w) ?? null,
  },
  erc8004: { get: async () => undefined, list: async () => [] },
  defaultChainId: CHAIN,
});
const registry = createAdapterRegistry([
  createSupplyChainAdapter({ resolver, chainId: CHAIN }),
]);
const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

/** The verify event as the pipeline saw it — policyRef injected
 *  (fixture lacks it; same patch the 237-1/2 tests apply). */
function patchedEvent(e: EconomicEventLike): EconomicEventLike {
  if (e.idempotencyKey !== verifyEvent.idempotencyKey) return e;
  return { ...e, payload: { ...e.payload, policyRef: POLICY } };
}

function depsOf(overrides: Partial<ReconcileDeps> = {}): ReconcileDeps {
  return {
    events: {
      get: async (ref) => {
        const e = eventById.get(ref.id);
        return e ? patchedEvent(e) : null;
      },
    },
    adapters: registry,
    resolver,
    policies: {
      get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
    },
    chainId: CHAIN,
    ...overrides,
  };
}

async function dogfoodArtifact() {
  const handoff = events.find(
    (e) => e.source === "supply_chain" && e.kind === "handoff" && e.seq === 4,
  )!;
  const built = buildCandidate(
    await registry.project(patchedEvent(verifyEvent)),
    {
      hopEventRefs: [refOf(await registry.project(handoff))],
      evidenceRefs: handoff.payload?.evidence,
    },
  );
  if (!built.ok) throw new Error("fixture candidate must build");
  const accepted = await verifyCandidate(built.candidate, {
    events: { get: async (ref) => eventById.get(ref.id) ?? null },
    verdicts: { project: (ev) => registry.project(ev) },
    resolver,
    policies: {
      get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
    },
    chainId: CHAIN,
  });
  if (accepted.verdict !== "ACCEPTED") throw new Error("must verify");
  const created = await createCommitment(accepted, {
    signer: createCommitmentSigner(TEST_KEY, CHAIN),
    store: createMemoryCommitmentStore(),
  });
  if (!created.ok) throw new Error("must create");
  return created.artifact;
}

const forged = (
  a: StateTransitionCommitment,
  over: Partial<StateTransitionCommitment>,
): StateTransitionCommitment => ({ ...a, ...over });

describe("reconciliation (SLICE-237-7)", () => {
  it("AC-1: dogfood artifact reconciles clean — 0 mismatches", async () => {
    const report = await reconcileCommitment(await dogfoodArtifact(), depsOf());
    expect(report.ok).toBe(true);
    expect(report.mismatches).toEqual([]);
  });

  it("EVENT_REF_BROKEN: missing causation event is reported", async () => {
    const artifact = await dogfoodArtifact();
    const handoff = events.find((e) => e.kind === "handoff" && e.seq === 4)!;
    const deps = depsOf({
      events: {
        get: async (ref) => {
          if (ref.id === handoff.idempotencyKey) return null;
          const e = eventById.get(ref.id);
          return e ? patchedEvent(e) : null;
        },
      },
    });
    const report = await reconcileCommitment(artifact, deps);
    expect(report.ok).toBe(false);
    const broken = report.mismatches.filter(
      (m) => m.type === RECONCILE_MISMATCH.EVENT_REF_BROKEN,
    );
    expect(broken).toHaveLength(1);
    expect(broken[0]!.ref?.id).toBe(handoff.idempotencyKey);
    // the missing hop also drains declared evidence → root drifts
    expect(
      report.mismatches.some(
        (m) => m.type === RECONCILE_MISMATCH.EVIDENCE_ROOT_MISMATCH,
      ),
    ).toBe(true);
  });

  it("EVENT_REF_BROKEN + STATE_MISMATCH: missing verdict event", async () => {
    const artifact = await dogfoodArtifact();
    const deps = depsOf({
      events: {
        get: async (ref) =>
          ref.id === verifyEvent.idempotencyKey
            ? null
            : (eventById.get(ref.id) ?? null),
      },
    });
    const report = await reconcileCommitment(artifact, deps);
    expect(report.ok).toBe(false);
    expect(
      report.mismatches.map((m) => m.type).sort(),
    ).toEqual(
      [RECONCILE_MISMATCH.EVENT_REF_BROKEN, RECONCILE_MISMATCH.STATE_MISMATCH].sort(),
    );
  });

  it("AC-3: forged toState (лишний переход) → STATE_MISMATCH", async () => {
    const artifact = forged(await dogfoodArtifact(), {
      toState: "supply-chain.closed-9",
    });
    const report = await reconcileCommitment(artifact, depsOf());
    expect(report.ok).toBe(false);
    const m = report.mismatches.find(
      (x) => x.type === RECONCILE_MISMATCH.STATE_MISMATCH,
    );
    expect(m).toBeDefined();
    const diff = m!.details as Record<string, { expected: unknown; actual: unknown }>;
    expect(diff.toState).toEqual({
      expected: "supply-chain.closed-9",
      actual: "supply-chain.verified",
    });
  });

  it("forged evidenceRoot → EVIDENCE_ROOT_MISMATCH", async () => {
    const artifact = forged(await dogfoodArtifact(), {
      evidenceRoot: {
        canonicalization: "RFC8785",
        hashAlgorithm: "SHA-256",
        domainSeparator: "agentbadge.evidence-root",
        value: ZERO64,
      },
    });
    const report = await reconcileCommitment(artifact, depsOf());
    expect(report.ok).toBe(false);
    const m = report.mismatches.find(
      (x) => x.type === RECONCILE_MISMATCH.EVIDENCE_ROOT_MISMATCH,
    );
    expect(m).toBeDefined();
    expect(m!.expected).toBe(ZERO64);
    expect(m!.actual).toBe(
      (await dogfoodArtifact()).evidenceRoot.value,
    );
  });

  it("forged policyHash → POLICY_MISMATCH (recompute drift)", async () => {
    const artifact = forged(await dogfoodArtifact(), {
      policyHash: {
        canonicalization: "RFC8785",
        hashAlgorithm: "SHA-256",
        domainSeparator: "agentbadge.policy",
        value: ZERO64,
      },
    });
    const report = await reconcileCommitment(artifact, depsOf());
    expect(report.ok).toBe(false);
    const m = report.mismatches.find(
      (x) => x.type === RECONCILE_MISMATCH.POLICY_MISMATCH,
    );
    expect(m).toBeDefined();
    expect(m!.expected).toBe(ZERO64);
  });

  it("re-verification REJECTED → POLICY_MISMATCH with reasons", async () => {
    const artifact = await dogfoodArtifact();
    const deps = depsOf({
      policies: { get: async () => null }, // policy registry lost the ref
    });
    const report = await reconcileCommitment(artifact, deps);
    expect(report.ok).toBe(false);
    const m = report.mismatches.find(
      (x) => x.type === RECONCILE_MISMATCH.POLICY_MISMATCH,
    );
    expect(m).toBeDefined();
    expect(m!.details?.reasons).toBeDefined();
  });

  it("AC-4: report is machine-readable — Json round-trip, typed shape", async () => {
    const report = await reconcileCommitment(await dogfoodArtifact(), depsOf());
    const rt = JSON.parse(JSON.stringify(report));
    expect(rt.commitmentId).toBe(report.commitmentId);
    expect(rt.ok).toBe(true);
    expect(Array.isArray(rt.mismatches)).toBe(true);
    const bad = await reconcileCommitment(
      forged(await dogfoodArtifact(), { toState: "supply-chain.x-1" }),
      depsOf(),
    );
    const rtBad = JSON.parse(JSON.stringify(bad));
    expect(rtBad.ok).toBe(false);
    // 237-10 H-4: a forged row trips the integrity step FIRST
    // (commitmentId/key mismatch), then the replay diff still lands.
    expect(rtBad.mismatches[0].type).toBe(
      RECONCILE_MISMATCH.ARTIFACT_INTEGRITY,
    );
    expect(
      rtBad.mismatches.map((m: { type: string }) => m.type),
    ).toContain(RECONCILE_MISMATCH.STATE_MISMATCH);
    expect(typeof rtBad.mismatches[0].message).toBe("string");
  });

  it("reconcileCommitments: every stored artifact → one report", async () => {
    const store = createMemoryCommitmentStore();
    const artifact = await dogfoodArtifact();
    store.put({ artifact, storedAt: new Date().toISOString() });
    store.put({
      artifact: forged(artifact, {
        toState: "supply-chain.x-1",
        commitmentId: { ...artifact.commitmentId, value: `0x${"9".repeat(64)}` },
      }),
      storedAt: new Date().toISOString(),
    });
    const reports = await reconcileCommitments(store, depsOf());
    expect(reports).toHaveLength(2);
    expect(reports.filter((r) => r.ok)).toHaveLength(1);
    expect(reports.filter((r) => !r.ok)).toHaveLength(1);
  });
});
