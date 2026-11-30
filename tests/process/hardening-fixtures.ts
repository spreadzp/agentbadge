/** 237-10 hardening test fixtures — shared by
 *  commitment-audit-hardening.test.ts and
 *  commitment-audit-hardening-n.test.ts (staged-file token limit). */
import { readFileSync } from "node:fs";
import type { Hex } from "viem";
import { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../../src/server/lib/process/projections/types";
import { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import { buildCandidate } from "../../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../../src/server/lib/process/commitment/digests";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import type { VerificationResult } from "../../src/server/lib/process/commitment/verification-types";

export const CHAIN = 1874;
export const ORG = `0x${"aa".repeat(20)}`;
export const AGENT = `0x${"bb".repeat(20)}`;
export const DEVICE = `0x${"cc".repeat(20)}`;
export const POLICY = "agentbadge:policy:delivery-accept/1";
export const SELF = "0x5555555555555555555555555555555555555555" as const;
export const MEMO = "0x7777777777777777777777777777777777777777" as const;
export const TX = "0xcafecafecafecafecafecafecafecafecafecafecafecafecafecafecafecafe" as Hex;
export const TEST_KEY = `0x${"11".repeat(32)}`;
export const POLICY_DEF = {
  policyId: "delivery-accept",
  version: "1",
  requiredEvidenceTypes: ["gps", "temperature", "signature"],
  allowedTransitions: ["supply-chain.paid>supply-chain.verified"],
};
export const POLICY_DEF_HASH = portableDigest(
  DIGEST_DOMAIN_SEPARATORS.POLICY,
  POLICY_DEF,
).value;

export const events = JSON.parse(
  readFileSync(`${import.meta.dirname}/fixtures/dogfood/events.json`, "utf8"),
) as EconomicEventLike[];
export const eventById = new Map(
  events.filter((e) => e.idempotencyKey).map((e) => [e.idempotencyKey!, e]),
);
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
export const resolver = createActorResolver({
  actors: {
    getById: async (w) =>
      (new Map(
        [ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" }]),
      )).get(w) ?? null,
  },
  erc8004: { get: async () => undefined, list: async () => [] },
  defaultChainId: CHAIN,
});
export const registry = createAdapterRegistry([
  createSupplyChainAdapter({ resolver, chainId: CHAIN }),
]);
export const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

export async function dogfoodAccepted(): Promise<VerificationResult> {
  const handoff = events.find((e) => e.kind === "handoff" && e.seq === 4)!;
  const verify = events.find((e) => e.kind === "verify" && e.seq === 6)!;
  const built = buildCandidate(
    await registry.project({
      ...verify,
      payload: { ...verify.payload, policyRef: POLICY },
    }),
    {
      hopEventRefs: [refOf(await registry.project(handoff))],
      evidenceRefs: handoff.payload?.evidence,
    },
  );
  if (!built.ok) throw new Error("fixture candidate must build");
  const r = await verifyCandidate(built.candidate, {
    events: { get: async (ref) => eventById.get(ref.id) ?? null },
    verdicts: { project: (ev) => registry.project(ev) },
    resolver,
    policies: {
      get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }),
    },
    chainId: CHAIN,
  });
  if (r.verdict !== "ACCEPTED") throw new Error("must verify");
  return r;
}

export function sched() {
  const q: { fn: () => void; ms: number }[] = [];
  return {
    q,
    schedule: (fn: () => void, ms: number) => void q.push({ fn, ms }),
    async flush() {
      while (q.length) {
        q.shift()!.fn();
        await new Promise<void>((r) => setImmediate(r));
      }
    },
  };
}
