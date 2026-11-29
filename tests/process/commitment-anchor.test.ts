/**
 * SLICE-237-4: anchor send-mechanics — the "process" memoId prefix.
 * EaaS-anchor test convention: the external boundary is the encoded
 * memo tx, so integration = injected SendAnchorFn capturing calldata +
 * decodeFunctionData assertions (no live chain). Statuses/outbox are
 * 237-5; here: prefix audit, determinism, 1:1 commitmentId↔anchor,
 * artifactHash in the memo payload.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeFunctionData } from "viem";
import type { Hex } from "viem";
import { MEMO_ABI, MEMO_CONTRACT, memoIdFor } from "@agentbadge/circle-payments";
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
import { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import { createMemoryCommitmentStore } from "../../src/server/lib/process/commitment/store";
import {
  anchorCommitment,
  COMMITMENT_MEMO_NAMESPACE,
  commitmentMemoId,
} from "../../src/server/lib/process/commitment/anchor";

const CHAIN = 1874;
const SELF = "0x3333333333333333333333333333333333333333" as const;
const SUBJECT = "0x4444444444444444444444444444444444444444" as const;
const TX = "0xbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeef" as Hex;
const TEST_KEY = `0x${"11".repeat(32)}`;

const CHAIN_AND_REF =
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const HASH =
  "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as Hex;

/* ------------------------- prefix audit (slice AC-1) ------------------------ */

/** Every memoIdFor prefix already emitted by this codebase — grep-fixed
 *  at slice time: eaas anchor.ts, eaas-eval settle.ts, chain
 *  chain-flush.ts, settlement services/anchor.ts, venue-feedback
 *  reputation.ts, venue-export venue-api-export.ts, witness
 *  witness/anchor.ts, agentbadge arc-commerce-demo.mts. */
const KNOWN_PREFIXES = [
  "eaas",
  "eaas-eval",
  "chain",
  "settlement",
  "venue-feedback",
  "venue-export",
  "witness",
  "agentbadge",
];

describe("anchor prefix audit (SLICE-237-4)", () => {
  it("the 'process' namespace does not collide with any existing prefix", () => {
    expect(COMMITMENT_MEMO_NAMESPACE).toBe("process");
    const mine = commitmentMemoId(CHAIN_AND_REF);
    for (const prefix of KNOWN_PREFIXES) {
      expect(prefix).not.toBe("process");
      expect(mine).not.toBe(memoIdFor(prefix, CHAIN_AND_REF));
    }
    expect(mine).toBe(memoIdFor("process", CHAIN_AND_REF));
  });

  it("memoIdFor('process', id) is deterministic — same id, same memoId", () => {
    expect(commitmentMemoId(CHAIN_AND_REF)).toBe(
      commitmentMemoId(CHAIN_AND_REF),
    );
    expect(commitmentMemoId(CHAIN_AND_REF)).not.toBe(
      commitmentMemoId(`${CHAIN_AND_REF}x`),
    );
  });
});

/* ------------------------------ send mechanics ---------------------------- */

const captureSend = () => {
  const sent: { to: `0x${string}`; data: Hex }[] = [];
  return {
    sent,
    send: async (tx: { to: `0x${string}`; data: Hex }) => {
      sent.push(tx);
      return { txHash: TX, blockNumber: 42n };
    },
  };
};
const decodeMemo = (data: Hex) =>
  decodeFunctionData({ abi: MEMO_ABI, data }).args as [
    `0x${string}`,
    Hex,
    Hex,
    Hex,
  ];

describe("anchorCommitment send mechanics", () => {
  const artifact = {
    commitmentId: {
      namespace: "agentbadge:commitment",
      referenceType: "id",
      value: CHAIN_AND_REF,
    },
    artifactHash: { algorithm: "KECCAK-256" as const, value: HASH },
  };

  it("sends memo(target, '0x', memoIdFor('process', id), artifactHash) to the memo contract", async () => {
    const { sent, send } = captureSend();
    const res = await anchorCommitment(artifact, {
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      send,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(MEMO_CONTRACT);
    const [target, data, memoId, memoData] = decodeMemo(sent[0]!.data);
    expect(target).toBe(SELF); // self-anchor default
    expect(data).toBe("0x");
    expect(memoId).toBe(memoIdFor("process", CHAIN_AND_REF));
    expect(memoData).toBe(HASH); // keccak256 artifactHash verbatim — never sha256
    expect(res).toEqual({ txHash: TX, blockNumber: 42n, memoId });
  });

  it("explicit target overrides the self-anchor default", async () => {
    const { sent, send } = captureSend();
    await anchorCommitment(
      artifact,
      { memo: MEMO_CONTRACT, selfAddress: SELF, send },
      SUBJECT,
    );
    expect(decodeMemo(sent[0]!.data)[0]).toBe(SUBJECT);
  });

  it("same pair → identical calldata + memoId (lookup-level idempotency)", async () => {
    const { sent, send } = captureSend();
    const r1 = await anchorCommitment(artifact, {
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      send,
    });
    const r2 = await anchorCommitment(artifact, {
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      send,
    });
    expect(r1.memoId).toBe(r2.memoId);
    expect(sent[0]!.data).toBe(sent[1]!.data); // resend emits the same memo
    expect(sent).toHaveLength(2); // record-level dedup is the 237-5 outbox
  });
});

/* -------------------- real rail: artifact → memo hash match ------------------ */

const ORG = `0x${"aa".repeat(20)}`;
const AGENT = `0x${"bb".repeat(20)}`;
const DEVICE = `0x${"cc".repeat(20)}`;
const POLICY = "agentbadge:policy:delivery-accept/1";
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

describe("real commitment → anchor (1:1 + hash match)", () => {
  it("memo memoData equals the artifact's keccak256 artifactHash", async () => {
    const handoff = events.find(
      (e) =>
        e.source === "supply_chain" && e.kind === "handoff" && e.seq === 4,
    )!;
    const verify = events.find(
      (e) => e.source === "supply_chain" && e.kind === "verify" && e.seq === 6,
    )!;
    const handoffP = await registry.project(handoff);
    const verifyP = await registry.project({
      ...verify,
      payload: { ...verify.payload, policyRef: POLICY },
    });
    const built = buildCandidate(verifyP, {
      hopEventRefs: [refOf(handoffP)],
      evidenceRefs: handoff.payload?.evidence,
    });
    if (!built.ok) throw new Error("fixture candidate must build");
    const accepted = await verifyCandidate(built.candidate, {
      events: { get: async (ref) => eventById.get(ref.id) ?? null },
    verdicts: { project: (ev) => registry.project(ev) },
      resolver,
      policies: {
        get: async () => ({
          definition: POLICY_DEF,
          policyHash: POLICY_DEF_HASH,
        }),
      },
      chainId: CHAIN,
    });
    const created = await createCommitment(accepted, {
      signer: createCommitmentSigner(TEST_KEY, CHAIN),
      store: createMemoryCommitmentStore(),
    });
    if (!created.ok) throw new Error("must create");

    const { sent, send } = captureSend();
    const res = await anchorCommitment(created.artifact, {
      memo: MEMO_CONTRACT,
      selfAddress: SELF,
      send,
    });
    const [, , memoId, memoData] = decodeMemo(sent[0]!.data);
    // commitmentId ↔ anchor is 1:1 — derived, not stored
    expect(memoId).toBe(
      commitmentMemoId(created.artifact.commitmentId.value),
    );
    expect(res.memoId).toBe(memoId);
    // the anchored hash IS the sealed artifact hash — keccak256 verbatim
    expect(memoData).toBe(created.artifact.artifactHash.value);
  });
});
