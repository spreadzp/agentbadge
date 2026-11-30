/**
 * SLICE-237-8: e2e dogfood — the FULL commitment cycle on a live chain:
 *
 *   dogfood supply-chain events → adapter projection → buildCandidate →
 *   verifyCandidate (ACCEPTED) → createCommitment (real EIP-712 seal) →
 *   anchorer.enqueue → Memo tx on the venue chain → anchor row anchored.
 *
 * Same real-dep wiring as process-anchor-retry.ts (venue network env,
 * ARC_OPS_KEY ops authority, ARC_VERDICT_SIGNER_KEY seal, mirror-first
 * heal lookup). The artifact persists to the prod JSON store
 * (.data/process-commitments.json); a copy lands in
 * .data/e2e/artifact-<commitmentId>.json for the independent
 * verify-commitment-anchor.ts check (no store/DB access).
 *
 *   bun scripts/commitment-e2e-dogfood.ts          # live chain
 *   bun scripts/commitment-e2e-dogfood.ts --local  # CI: mock send,
 *                                                  # no chain needed
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolveVenueNetwork, publicClient } from "../src/server/lib/venue/chain";
import { arcChainFor } from "../src/server/lib/marketplace/chain";
import { getConfig } from "../src/config/env";
import { keyWallet, opsKey } from "../src/server/lib/eaas/keys";
import { mkEoaSend } from "../src/server/lib/eaas/anchor";
import type { SendAnchorFn } from "../src/server/lib/eaas/anchor";
import { createJsonCommitmentStore } from "../src/server/lib/process/commitment/store";
import { createJsonCommitmentAnchorStore } from "../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../src/server/lib/process/commitment/anchor-outbox";
import { createCommitmentSigner } from "../src/server/lib/process/commitment/commitment-signer";
import { createCommitment } from "../src/server/lib/process/commitment/create";
import { verifyCandidate } from "../src/server/lib/process/commitment/verification";
import { buildCandidate } from "../src/server/lib/process/commitment/candidate";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../src/server/lib/process/commitment/digests";
import {
  commitmentProjector,
  getTransitionProjectionStore,
} from "../src/server/lib/process/commitment/projection";
import { createFindAnchor, createMirrorLogs } from "../src/server/lib/verify/find-anchor";
import { createActorResolver } from "../src/server/lib/process/resolver/actor-resolver";
import { createAdapterRegistry } from "../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../src/server/lib/process/projections/types";

const LOCAL = process.argv.includes("--local");
const ANCHOR_WAIT_MS = 90_000;
const t0 = Date.now();
const stage = (name: string, t: number) =>
  console.log(`[${name}] +${Date.now() - t}ms`);

// ── chain + signing wiring (same seam as process-anchor-retry.ts) ──
const net = resolveVenueNetwork();
// chain must follow the RESOLVED net — a bstock override (eip155:5042)
// would sign chain-5042 while the RPC is testnet.
const chain = arcChainFor(net.chain.caip2);
const read = publicClient(net);
const ops = keyWallet(opsKey(), chain, net.chain.rpcUrl);
if (!ops.wallet || !ops.account) {
  console.error("ARC_OPS_KEY missing — ops authority required for anchors");
  process.exit(1);
}
const send: SendAnchorFn = LOCAL
  ? async () => ({
      txHash: `0x${"e2e0".repeat(15)}${"0".repeat(4)}` as `0x${string}`,
      blockNumber: 1n,
    })
  : mkEoaSend({ wallet: ops.wallet, account: ops.account, read, chain });
const signerKey = process.env.ARC_VERDICT_SIGNER_KEY;
if (!signerKey) {
  console.error("ARC_VERDICT_SIGNER_KEY missing — needs the seal signer");
  process.exit(1);
}
const signer = createCommitmentSigner(signerKey, chain.id);
console.log(
  `net=${net.name} chain=${chain.id} memo=${net.memo} ops=${ops.account.address}`,
);

// ── dogfood candidate: fixture events → real adapter → buildCandidate ──
let t = Date.now();
const DIR = `${import.meta.dirname}/../tests/process/fixtures/dogfood`;
const events = JSON.parse(
  readFileSync(`${DIR}/events.json`, "utf8"),
) as EconomicEventLike[];
const eventById = new Map(
  events.filter((e) => e.idempotencyKey).map((e) => [e.idempotencyKey!, e]),
);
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
// The fixture verify ran UNDER the registry policy — the SoT view must
// carry policyRef (same patch the 237-2 test applies).
const verifyEv = events.find((e) => e.kind === "verify" && e.seq === 6)!;
eventById.set(verifyEv.idempotencyKey!, {
  ...verifyEv,
  payload: { ...verifyEv.payload, policyRef: POLICY },
});
const resolver = createActorResolver({
  actors: {
    getById: async (w) =>
      (new Map([ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" as const }]))).get(w) ??
      null,
  },
  erc8004: { get: async () => undefined, list: async () => [] },
  defaultChainId: chain.id,
});
const registry = createAdapterRegistry([
  createSupplyChainAdapter({ resolver, chainId: chain.id }),
]);
const handoffEv = events.find(
  (e) => e.source === "supply_chain" && e.kind === "handoff" && e.seq === 4,
)!;
const payEv = events.find(
  (e) => e.source === "supply_chain" && e.kind === "pay" && e.seq === 5,
)!;
const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});
const handoffP = await registry.project(handoffEv);
const verifyP = await registry.project({
  ...verifyEv,
  payload: { ...verifyEv.payload, policyRef: POLICY },
});
const payP = await registry.project(payEv);
const built = buildCandidate(verifyP, {
  hopEventRefs: [refOf(handoffP)],
  evidenceRefs: handoffEv.payload?.evidence,
  relatedSettlementRefs: [refOf(payP)],
});
if (!built.ok) {
  console.error("buildCandidate rejected:", built.rejection);
  process.exit(1);
}
stage("candidate", t);

// ── verify (real service — fixture events as the SoT ledger view) ──
t = Date.now();
const vr = await verifyCandidate(built.candidate, {
  events: { get: async (ref) => eventById.get(ref.id) ?? null },
  verdicts: { project: (ev) => registry.project(ev) },
  resolver,
  policies: {
    get: async () => ({
      definition: POLICY_DEF,
      policyHash: POLICY_DEF_HASH,
    }),
  },
  chainId: chain.id,
});
if (vr.verdict !== "ACCEPTED") {
  console.error("verifyCandidate verdict:", vr.verdict, vr.reasons);
  process.exit(1);
}
stage("verify", t);

// ── commit + anchor (real stores + real onchain send) ──
t = Date.now();
const commitments = createJsonCommitmentStore();
const anchors = createJsonCommitmentAnchorStore();
const anchorer = createCommitmentAnchorer({
  store: anchors,
  artifacts: commitments,
  memo: net.memo,
  selfAddress: ops.account.address,
  send,
  expectedSigner: signer.address,
  chainId: chain.id,
  ...(LOCAL
    ? {}
    : {
        findAnchor: createFindAnchor({
          read,
          memo: net.memo,
          expectedSender: ops.account.address,
          mirrorLogs: createMirrorLogs(
            process.env.ARC_MIRROR_URL ??
              "https://testnet.mirrornode.hedera.com",
          ),
          lookbackBlocks: 20_000n,
        }),
      }),
  onAnchored: (rec) =>
    commitmentProjector(getTransitionProjectionStore()).onAnchor(rec),
});
const cr = await createCommitment(vr, {
  signer,
  store: commitments,
  anchors: anchorer,
});
if (!cr.ok) {
  console.error("createCommitment:", cr.code, cr.message);
  process.exit(1);
}
const artifact = cr.artifact;
const commitmentId = artifact.commitmentId.value;
stage("commit", t);
console.log(
  `commitmentId=${commitmentId} created=${cr.created} artifactHash=${artifact.artifactHash.value}`,
);

// The enqueue inside createCommitment schedules attempt 1 — poll the
// anchor row until anchored (txHash lands via send→receipt wait).
// A pre-existing pending row (earlier failed run) gets ONE inline
// retry — the D-237-Q3 reanimate path; enqueue alone no-ops on it.
t = Date.now();
let row: ReturnType<typeof anchors.get>;
row = anchors.get(commitmentId);
if (row && row.status === "pending" && row.attempts > 0) {
  console.log(`pending row (attempts=${row.attempts}) — inline retry()`);
  await anchorer.retry(commitmentId);
}
while (Date.now() - t < ANCHOR_WAIT_MS) {
  row = anchors.get(commitmentId);
  if (row?.status === "anchored") break;
  if (row?.status === "failed_final") {
    console.error("anchor failed_final:", row.lastError);
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 2_000));
}
if (row?.status !== "anchored") {
  console.error(`anchor timeout — status=${row?.status ?? "no row"}`);
  process.exit(2);
}
stage("anchor", t);
// Projection refresh is best-effort in a standalone script — a DB-less
// run (InMemory store) returns fast; a DB-wired env that can't reach
// prisma must not stall the anchor proof.
await Promise.race([
  anchorer.drainNotify(),
  new Promise((r) => setTimeout(r, 5_000)),
]);

// ── report + artifact dump for the independent verify ──
mkdirSync(".data/e2e", { recursive: true });
const artifactPath = `.data/e2e/artifact-${commitmentId}.json`;
writeFileSync(artifactPath, JSON.stringify(artifact, null, 2));
const report = {
  commitmentId,
  artifactHash: artifact.artifactHash.value,
  memoId: row.memoId,
  txHash: row.txHash,
  blockNumber: String(row.blockNumber),
  network: net.name,
  chainId: chain.id,
  memo: net.memo,
  sender: ops.account.address,
  explorerTx: net.explorerTx(row.txHash as `0x${string}`),
  artifactPath,
  timings: { totalMs: Date.now() - t0 },
  mode: LOCAL ? "local-mock-send" : "live",
};
console.log(JSON.stringify(report, null, 2));
if (!LOCAL) {
  console.log(`verify: bun scripts/verify-commitment-anchor.ts ${artifactPath} ${row.txHash}`);
}
// Inflight prisma/pool handles can keep the loop alive after the proof
// is printed — the report above is complete; exit is explicit.
process.exit(0);
