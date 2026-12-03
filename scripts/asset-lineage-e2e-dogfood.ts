#!/usr/bin/env bun
/**
 * SLICE-239-5: asset-lineage e2e dogfood —
 *
 *   marked DEVIN-TEST parent batch → canonical custody ledger events →
 *   splitAsset 400kg → 250kg + 150kg → public lineage tree →
 *   child custody verify projections → TransitionCandidate verification →
 *   StateTransitionCommitment artifacts → commitment memo anchors.
 *
 * Modes are explicit:
 *   --local           in-memory DB/stores + mock anchor send; no chain writes
 *   --live --yes      dev/testnet commitment anchors + DATABASE_ENABLED-backed
 *                     ledger/asset persistence; spends only anchor gas
 *
 * The shipment custody events are canonical econ-events written through the
 * shipment helpers with InMemoryHopExecutor. They are process dogfood facts,
 * not escrow-spend proof; the live chain proof in this script is the
 * commitment memo anchor. All shipment ids must carry the DEVIN-TEST prefix.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { keccak256, toBytes } from "viem";
import { createDatabase, type Database } from "@agentbadge/database";
import { getConfig } from "../src/config/env";
import { resolveVenueNetwork, publicClient } from "../src/server/lib/venue/chain";
import { arcChainFor } from "../src/server/lib/marketplace/chain";
import { keyWallet, opsKey } from "../src/server/lib/eaas/keys";
import { mkEoaSend, type SendAnchorFn } from "../src/server/lib/eaas/anchor";
import { canonicalJson } from "../src/server/lib/eaas/verdict";
import {
  acceptShipment,
  createShipment,
  handoffHop,
  settleHop,
  verifyHop,
} from "../src/server/lib/econ-ledger/supply-chain/shipment";
import { seqFor, SHIPMENT_SOURCE } from "../src/server/lib/econ-ledger/supply-chain/state";
import { InMemoryHopExecutor } from "../src/server/lib/econ-ledger/supply-chain/executor";
import type { ShipmentDeps } from "../src/server/lib/econ-ledger/supply-chain/types";
import { shipmentAssetRef } from "../src/server/lib/process/adapters/helpers";
import { createAdapterRegistry } from "../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../src/server/lib/process/adapters/supply-chain";
import type { EconomicEventLike } from "../src/server/lib/process/adapters/types";
import type { ProcessEventProjection } from "../src/server/lib/process/projections/types";
import { createActorResolver } from "../src/server/lib/process/resolver/actor-resolver";
import { splitAsset } from "../src/server/lib/process/asset/operations";
import { lineageTree } from "../src/server/lib/process/asset/queries";
import { shipmentReplayLineage } from "../src/server/lib/econ-ledger/supply-chain/replay-lineage";
import { buildCandidate } from "../src/server/lib/process/commitment/candidate";
import { verifyCandidate } from "../src/server/lib/process/commitment/verification";
import {
  DIGEST_DOMAIN_SEPARATORS,
  portableDigest,
} from "../src/server/lib/process/commitment/digests";
import {
  createJsonCommitmentStore,
  createMemoryCommitmentStore,
} from "../src/server/lib/process/commitment/store";
import {
  createJsonCommitmentAnchorStore,
  createMemoryCommitmentAnchorStore,
} from "../src/server/lib/process/commitment/anchor-store";
import { createCommitmentAnchorer } from "../src/server/lib/process/commitment/anchor-outbox";
import { createCommitmentSigner } from "../src/server/lib/process/commitment/commitment-signer";
import { createCommitment } from "../src/server/lib/process/commitment/create";
import { commitmentProjector } from "../src/server/lib/process/commitment/projection";
import { createFindAnchor, createMirrorLogs } from "../src/server/lib/verify/find-anchor";

const args = process.argv.slice(2);
const LOCAL = args.includes("--local");
const LIVE = args.includes("--live");
const SEED_ONLY = args.includes("--seed-only");
if (LOCAL === LIVE) {
  console.error("usage: bun scripts/asset-lineage-e2e-dogfood.ts --local | --live --yes [--seed-only] [--shipment-id=devin-test-239-...]");
  process.exit(1);
}
if (LIVE && !args.includes("--yes")) {
  console.error("live mode requires --yes — it writes ledger/asset rows and spends anchor gas");
  process.exit(1);
}
if (SEED_ONLY && LOCAL) {
  console.error("--seed-only is meaningless in --local mode (no persistence to seed)");
  process.exit(1);
}

const log = (msg: string) => console.error(`[asset-lineage-e2e] ${msg}`);
const fail = (msg: string): never => {
  console.error(`[asset-lineage-e2e] FATAL ${msg}`);
  process.exit(1);
};
const argValue = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

const shipmentId = argValue("shipment-id") ?? `devin-test-239-${Date.now()}`;
if (!shipmentId.startsWith("devin-test-239-")) {
  fail("shipmentId must start with devin-test-239- — dogfood rows must be explicitly marked");
}
if (shipmentId.length > 100) fail("shipmentId too long for derived child ids");
const childSpecs = [
  { suffix: "split-a", quantity: "250", receiverLabel: "processing child" },
  { suffix: "split-b", quantity: "150", receiverLabel: "restaurant child" },
] as const;
const childShipmentIds = childSpecs.map((c) => `${shipmentId}-${c.suffix}`);
if (childShipmentIds.some((id) => id.length > 128)) {
  fail("derived child shipment id exceeds the 128-char contract bound");
}

const ORG = `0x${"aa".repeat(20)}` as `0x${string}`;
const AGENT = `0x${"bb".repeat(20)}` as `0x${string}`;
const DEVICE = `0x${"cc".repeat(20)}` as `0x${string}`;
const POLICY = "agentbadge:policy:delivery-accept/1";
const POLICY_DEF = {
  policyId: "delivery-accept",
  version: "1",
  requiredEvidenceTypes: ["weight", "signature"],
  allowedTransitions: ["supply-chain.paid>supply-chain.verified"],
};
const POLICY_DEF_HASH = portableDigest(DIGEST_DOMAIN_SEPARATORS.POLICY, POLICY_DEF).value;
const LOCAL_OPS_KEY = `0x${"11".repeat(32)}` as `0x${string}`;
const LOCAL_SIGNER_KEY = `0x${"22".repeat(32)}` as `0x${string}`;
const digestJson = (value: unknown) => keccak256(toBytes(canonicalJson(value)));

function loadDatabaseForRun(): { db: Database; mode: string } {
  if (LOCAL) return { db: createDatabase({ enabled: false }), mode: "in-memory" };
  const section = getConfig().database;
  if (!section?.enabled || !section.url) {
    fail("live mode requires DATABASE_ENABLED=true and DATABASE_URL — asset lineage must persist");
  }
  return {
    db: createDatabase({ enabled: true, url: section.url }),
    mode: "postgres",
  };
}

interface LifecycleResult {
  weightEvidenceHash: `0x${string}`;
  signatureEvidenceHash: `0x${string}`;
}

async function writeCustodyLifecycle(argsIn: {
  shipmentId: string;
  client: `0x${string}`;
  receiver: `0x${string}`;
  receiverType: "org" | "agent" | "device";
  amountUsdc: string;
  quantity: string;
  what: string;
  deps: ShipmentDeps;
}): Promise<LifecycleResult> {
  const { shipmentId: sid, client, receiver, amountUsdc, quantity, what, deps } = argsIn;
  await createShipment({
    shipmentId: sid,
    client,
    hops: [{ receiver, amountUsdc, what, where: "DEVIN-TEST custody lane", why: "EPIC-239 split lineage dogfood" }],
  }, deps);
  await acceptShipment(sid, 0, sid, receiver, deps);

  const weightEvidenceHash = digestJson({
    schema: "devin-test-weight-measurement/1",
    shipmentId: sid,
    property: "weight",
    value: quantity,
    unit: "kg",
  });
  const signatureEvidenceHash = digestJson({
    schema: "devin-test-custody-signature/1",
    shipmentId: sid,
    receiver,
  });
  await handoffHop(
    sid,
    0,
    { proofOfDelivery: `pod-${sid}` },
    client,
    receiver,
    deps,
    { what, where: "DEVIN-TEST custody lane", why: "EPIC-239 split lineage dogfood" },
    { custodian: { address: receiver, type: argsIn.receiverType, label: "DEVIN-TEST custodian" } },
    [
      { type: "weight", hash: weightEvidenceHash, issuer: { address: DEVICE, type: "device", label: "DEVIN-TEST scale" } },
      { type: "signature", hash: signatureEvidenceHash, issuer: { address: receiver, type: argsIn.receiverType, label: "DEVIN-TEST receiver" } },
    ],
  );
  await settleHop(sid, 0, amountUsdc, client, receiver, deps, { rail: "other" });
  await verifyHop(sid, 0, "pass", client, receiver, deps, {
    policyRef: POLICY,
    verifierVersion: "asset-lineage-e2e/0.1.0",
    evidenceHash: digestJson([weightEvidenceHash, signatureEvidenceHash]),
  });
  return { weightEvidenceHash, signatureEvidenceHash };
}

async function eventByKey(db: Database, sourceId: string, seq: number): Promise<EconomicEventLike> {
  const key = `ev:${SHIPMENT_SOURCE}:${sourceId}:${seq}`;
  const row = await db.econLedger.getByKey(key);
  if (!row) throw new Error(`missing ledger event ${key}`);
  return row.event as EconomicEventLike;
}

const refOf = (p: ProcessEventProjection) => ({
  spec: p.sourceEvent.spec,
  id: p.sourceEvent.id,
});

async function waitAnchored(
  anchorer: ReturnType<typeof createCommitmentAnchorer>,
  anchors: ReturnType<typeof createMemoryCommitmentAnchorStore>,
  commitmentId: string,
): Promise<NonNullable<ReturnType<typeof anchors.get>>> {
  const started = Date.now();
  let row = anchors.get(commitmentId);
  if (row && row.status === "pending" && row.attempts > 0) {
    await anchorer.retry(commitmentId);
  }
  while (Date.now() - started < (LOCAL ? 10_000 : 90_000)) {
    row = anchors.get(commitmentId);
    if (row?.status === "anchored") return row;
    if (row?.status === "failed_final") throw new Error(`anchor failed_final: ${row.lastError}`);
    await new Promise((resolve) => setTimeout(resolve, LOCAL ? 100 : 2_000));
  }
  throw new Error(`anchor timeout — status=${row?.status ?? "no row"}`);
}

async function main() {
  const t0 = Date.now();
  const { db, mode: databaseMode } = loadDatabaseForRun();
  // 245-10 seam: the dogfood contour is EXPLICITLY testnet, independent of
  // the ambient ARC_NETWORK (prod env points the venue at mainnet — anchors
  // there would spend real gas; the override reads testnet receipts/RPC).
  const net = resolveVenueNetwork("testnet");
  if (net.name === "mainnet") fail("dogfood anchors are testnet-only");
  const chain = arcChainFor(net.chain.caip2);
  const read = publicClient(net);
  // seed-only never signs/seals/anchors — dummy local keys are structurally
  // fine there (never chain-touching); live commitment mode requires real ones.
  const opsPrivateKey = LOCAL ? LOCAL_OPS_KEY : (opsKey() ?? (SEED_ONLY ? LOCAL_OPS_KEY : null));
  const ops = keyWallet(opsPrivateKey, chain, net.chain.rpcUrl);
  if ((!ops.wallet || !ops.account) && !SEED_ONLY) fail("ARC_OPS_KEY missing — ops authority required for anchors");
  const signerKey = LOCAL ? LOCAL_SIGNER_KEY : (process.env.ARC_VERDICT_SIGNER_KEY ?? (SEED_ONLY ? LOCAL_SIGNER_KEY : undefined));
  if (!signerKey) fail("ARC_VERDICT_SIGNER_KEY missing — needs the commitment seal signer");
  const signer = createCommitmentSigner(signerKey as `0x${string}`, chain.id);

  let localAnchorSeq = 0;
  const send: SendAnchorFn = LOCAL
    ? async ({ data }) => ({
        txHash: digestJson({ mockAnchor: data, seq: ++localAnchorSeq }),
        blockNumber: 1n,
      })
    : mkEoaSend({ wallet: ops.wallet, account: ops.account, read, chain });
  log(`net=${net.name} chain=${chain.id} db=${databaseMode} shipment=${shipmentId}`);

  const executor = new InMemoryHopExecutor();
  const shipmentDeps: ShipmentDeps = { ledger: db.econLedger, executor };

  // Parent batch custody: canonical econ-events make the batch replayable.
  await writeCustodyLifecycle({
    shipmentId,
    client: ORG,
    receiver: AGENT,
    receiverType: "agent",
    amountUsdc: "0.01",
    quantity: "400",
    what: "DEVIN-TEST parent batch — 400kg salmon lot",
    deps: shipmentDeps,
  });
  log("parent custody lifecycle written");

  const parentRef = shipmentAssetRef(shipmentId);
  const childRefs = childShipmentIds.map(shipmentAssetRef);
  const operationEventRef = {
    spec: "asset-lineage-split/1",
    id: `split:${shipmentId}`,
    parent: shipmentId,
    children: childSpecs.map((child, i) => ({
      shipmentId: childShipmentIds[i],
      quantity: child.quantity,
      unit: "kg",
    })),
  };
  const split = await splitAsset({
    parent: { assetRef: parentRef, quantity: "400", unit: "kg" },
    children: childRefs.map((assetRef, i) => ({
      assetRef,
      quantity: childSpecs[i]!.quantity,
      unit: "kg",
    })),
    operationEventRef,
  }, db.assets);
  if (!split.ok) fail(`splitAsset rejected: ${split.rejection.code} ${split.rejection.message}`);
  log(`split accepted edges=${split.relationships.length}`);

  const treeA = await lineageTree({ assetRef: parentRef }, db.assets);
  const treeB = await lineageTree({ assetRef: parentRef }, db.assets);
  if (!treeA || !treeB) fail("parent lineage tree missing after split");
  const rebuildBitStable = canonicalJson(treeA) === canonicalJson(treeB);
  if (!rebuildBitStable) fail("lineage tree rebuild read is not bit-stable");
  const publicLineage = await shipmentReplayLineage(db.assets, shipmentId);
  if (!publicLineage || publicLineage.root.children.length !== 2) {
    fail("public lineage projection missing the two child nodes");
  }

  const resolver = createActorResolver({
    actors: {
      getById: async (w) =>
        (new Map([ORG, AGENT, DEVICE].map((a) => [a, { type: "EXTERNAL_AGENT" as const }]))).get(w) ?? null,
    },
    erc8004: { get: async () => undefined, list: async () => [] },
    defaultChainId: chain.id,
  });
  const registry = createAdapterRegistry([
    createSupplyChainAdapter({ resolver, chainId: chain.id }),
  ]);
  const commitments = LOCAL ? createMemoryCommitmentStore() : createJsonCommitmentStore();
  const anchors = LOCAL ? createMemoryCommitmentAnchorStore() : createJsonCommitmentAnchorStore();
  const projector = commitmentProjector(db.stateTransitionProjections);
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
            mirrorLogs: createMirrorLogs(process.env.ARC_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com"),
            lookbackBlocks: 20_000n,
          }),
        }),
    onAnchored: (rec) => projector.onAnchor(rec),
  });

  mkdirSync(".data/e2e", { recursive: true });
  const commitmentReports = [];
  for (const [i, childId] of childShipmentIds.entries()) {
    if (SEED_ONLY) {
      // seed-only: custody events + lineage are what the public replay
      // surface reads — commitments/anchors are skipped entirely, so no
      // signer/ops keys or anchor gas are needed on the seeding host.
      await writeCustodyLifecycle({
        shipmentId: childId,
        client: AGENT,
        receiver: i === 0 ? DEVICE : ORG,
        receiverType: i === 0 ? "device" : "org",
        amountUsdc: "0.01",
        quantity: childSpecs[i]!.quantity,
        what: `DEVIN-TEST ${childSpecs[i]!.receiverLabel} — ${childSpecs[i]!.quantity}kg`,
        deps: shipmentDeps,
      });
      log(`child custody lifecycle written (seed-only): ${childId}`);
      continue;
    }
    const spec = childSpecs[i]!;
    const receiver = i === 0 ? DEVICE : ORG;
    await writeCustodyLifecycle({
      shipmentId: childId,
      client: AGENT,
      receiver,
      receiverType: i === 0 ? "device" : "org",
      amountUsdc: "0.01",
      quantity: spec.quantity,
      what: `DEVIN-TEST ${spec.receiverLabel} — ${spec.quantity}kg`,
      deps: shipmentDeps,
    });
    log(`child custody lifecycle written: ${childId}`);

    const handoffEv = await eventByKey(db, childId, seqFor(0, "handoff"));
    const payEv = await eventByKey(db, childId, seqFor(0, "pay"));
    const verifyEv = await eventByKey(db, childId, seqFor(0, "verify"));
    const handoffP = await registry.project(handoffEv);
    const payP = await registry.project(payEv);
    const verifyP = await registry.project(verifyEv);
    const built = buildCandidate(verifyP, {
      hopEventRefs: [refOf(handoffP)],
      evidenceRefs: handoffEv.payload?.evidence,
      relatedSettlementRefs: [refOf(payP)],
    });
    if (!built.ok) fail(`buildCandidate ${childId}: ${built.rejection.code} ${built.rejection.message}`);
    const verification = await verifyCandidate(built.candidate, {
      events: { get: async (ref) => (await db.econLedger.getByKey(ref.id))?.event as EconomicEventLike ?? null },
      verdicts: { project: (ev) => registry.project(ev) },
      resolver,
      policies: { get: async () => ({ definition: POLICY_DEF, policyHash: POLICY_DEF_HASH }) },
      chainId: chain.id,
    });
    if (verification.verdict !== "ACCEPTED") {
      fail(`verifyCandidate ${childId}: ${verification.reasons.map((r) => `${r.code}:${r.message}`).join("; ")}`);
    }
    const created = await createCommitment(verification, { signer, store: commitments, anchors: anchorer });
    if (!created.ok) fail(`createCommitment ${childId}: ${created.code} ${created.message}`);
    const artifact = created.artifact;
    const commitmentId = artifact.commitmentId.value;
    await projector.onCreated(artifact, created.storedAt, anchors.get(commitmentId));
    const row = await waitAnchored(anchorer, anchors, commitmentId);
    const artifactPath = `.data/e2e/artifact-${commitmentId}.json`;
    writeFileSync(artifactPath, JSON.stringify(artifact, null, 2));
    commitmentReports.push({
      childShipmentId: childId,
      commitmentId,
      artifactHash: artifact.artifactHash.value,
      memoId: row.memoId,
      txHash: row.txHash,
      blockNumber: row.blockNumber?.toString(),
      explorerTx: row.txHash ? net.explorerTx(row.txHash) : undefined,
      artifactPath,
      created: created.created,
    });
    log(`commitment anchored: ${commitmentId}`);
  }

  await Promise.race([
    anchorer.drainNotify(),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);

  const report = {
    mode: LOCAL ? "local-mock-anchor" : SEED_ONLY ? "live-seed-only-no-anchors" : "live-testnet-anchor",
    testDataMarker: "DEVIN-TEST",
    auditGateCaveat: "D-239-Q7 owner waiver — Arc confirm remains deferred audit debt",
    databaseMode,
    shipmentId,
    childShipmentIds,
    split: {
      parentQuantity: "400",
      unit: "kg",
      children: childSpecs.map((c) => ({ quantity: c.quantity, unit: "kg" })),
      operationEventRef,
      relationshipCount: split.relationships.length,
    },
    lineage: {
      rebuildBitStable,
      public: publicLineage,
    },
    commitments: commitmentReports,
    custodyLedgerMode: "canonical econ-events via shipment helpers + InMemoryHopExecutor; no escrow-spend claim",
    timings: { totalMs: Date.now() - t0 },
  };
  const reportPath = `.data/e2e/asset-lineage-report-${shipmentId}.json`;
  writeFileSync(reportPath, JSON.stringify({ ...report, reportPath }, null, 2));
  // stdout contract (dogfood convention): one single-line JSON document —
  // log lines may precede it, the LAST line is the machine-readable report.
  console.log(JSON.stringify({ ...report, reportPath }));
  await db.close().catch(() => undefined);
  process.exit(0);
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
