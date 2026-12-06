#!/usr/bin/env bun
/**
 * SLICE-240-5: measurement + asset-lineage e2e dogfood —
 *
 *   marked DEVIN-TEST parent batch → canonical custody ledger events →
 *   splitAsset 400kg → 250kg + 150kg → signed synthetic temperature
 *   MeasurementObservation series → strict 240-1 ingest → 240-3 evidence
 *   references in child custody/commitment evidence → public lineage tree →
 *   TransitionCandidate verification → StateTransitionCommitment artifacts →
 *   commitment memo anchors.
 *
 * Modes are explicit:
 *   --local           in-memory DB/stores + ephemeral device key + mock anchor send; no chain writes
 *   --live --yes      dev/testnet commitment anchors + DATABASE_ENABLED-backed
 *                     ledger/asset/measurement persistence; spends only anchor gas
 *
 * The shipment custody events are canonical econ-events written through the
 * shipment helpers with InMemoryHopExecutor. They are process dogfood facts,
 * not escrow-spend proof; the live chain proof in this script is the
 * commitment memo anchor. All shipment ids must carry the DEVIN-TEST prefix.
 * Measurement rows/artifacts are synthetic test data, never real-sensor claims.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolveVenueNetwork, publicClient } from "../src/server/lib/venue/chain";
import { arcChainFor } from "../src/server/lib/marketplace/chain";
import { keyWallet, opsKey } from "../src/server/lib/eaas/keys";
import { mkEoaSend, type SendAnchorFn } from "../src/server/lib/eaas/anchor";
import { canonicalJson } from "../src/server/lib/eaas/verdict";
import { InMemoryHopExecutor } from "../src/server/lib/econ-ledger/supply-chain/executor";
import type { ShipmentDeps } from "../src/server/lib/econ-ledger/supply-chain/types";
import { shipmentAssetRef } from "../src/server/lib/process/adapters/helpers";
import { createAdapterRegistry } from "../src/server/lib/process/adapters";
import { createSupplyChainAdapter } from "../src/server/lib/process/adapters/supply-chain";
import { createActorResolver } from "../src/server/lib/process/resolver/actor-resolver";
import { splitAsset } from "../src/server/lib/process/asset/operations";
import { lineageTree } from "../src/server/lib/process/asset/queries";
import { shipmentReplayLineage } from "../src/server/lib/econ-ledger/supply-chain/replay-lineage";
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
import { commitmentProjector } from "../src/server/lib/process/commitment/projection";
import { createFindAnchor, createMirrorLogs } from "../src/server/lib/verify/find-anchor";
import type { MeasurementIngestDeps } from "../src/server/lib/process/measurement/ingest";
import type { EvidenceRefWrite } from "@agentbadge/econ-events";
import { digestJson, fail, log } from "./lib/measurement-lineage-dogfood-common";
import { loadDatabaseForRun } from "./lib/measurement-lineage-dogfood-runtime";
import { writeCustodyLifecycle } from "./lib/measurement-lineage-dogfood-custody";
import { anchorChildMeasurementCommitment } from "./lib/measurement-lineage-dogfood-commitment";
import {
  MEASUREMENT_PROPERTY,
  MEASUREMENT_SERIAL,
  MEASUREMENT_UNIT,
  ingestOneMeasurement,
  measurementAssetRef,
  measurementDeviceRun,
  measurementStreamState,
  type MeasurementReportEntry,
} from "./lib/measurement-lineage-dogfood-measurements";

const args = process.argv.slice(2);
const LOCAL = args.includes("--local");
const LIVE = args.includes("--live");
const SEED_ONLY = args.includes("--seed-only");
if (LOCAL === LIVE) {
  console.error("usage: bun scripts/measurement-lineage-e2e-dogfood.ts --local | --live --yes [--seed-only] [--shipment-id=devin-test-240-...]");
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

const argValue = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

const shipmentId = argValue("shipment-id") ?? `devin-test-240-${Date.now()}`;
if (!shipmentId.startsWith("devin-test-240-")) {
  fail("shipmentId must start with devin-test-240- — dogfood rows must be explicitly marked");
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

async function main() {
  const t0 = Date.now();
  const { db, mode: databaseMode } = loadDatabaseForRun(LOCAL);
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

  const parentRef = shipmentAssetRef(shipmentId);
  const childRefs = childShipmentIds.map(shipmentAssetRef);
  await db.assets.registerAsset({
    domain: parentRef.domain,
    assetType: parentRef.assetType,
    externalReferences: parentRef.externalReferences.map((ref) => ({ ...ref })),
  });

  // SLICE-240-5: strict-asset measurement ingest requires registered
  // AssetRefs. Register the parent identity explicitly before its custody
  // handoff so the parent measurement evidence can enter that transition;
  // splitAsset later ensures the same parent idempotently and registers the
  // children. The stream is device+property scoped, so live reruns continue
  // the chain instead of restarting at sequence 1.
  const measurementRun = measurementDeviceRun(LOCAL);
  const measurementDeps: MeasurementIngestDeps = {
    artifacts: db.artifacts,
    measurementIngests: db.measurementIngests,
    assets: db.assets,
    registry: [measurementRun.record],
  };
  const streamStart = await measurementStreamState(measurementDeps, measurementRun.record);
  let nextMeasurementSequence = streamStart.nextSequence;
  let previousMeasurementHash = streamStart.previousRecordHash;
  const measurementReports: MeasurementReportEntry[] = [];
  const measurementEvidenceByShipment = new Map<string, EvidenceRefWrite[]>();
  // EPIC-244 A2: ingest validates observedAt against the real receive clock.
  // These synthetic measurements are generated and submitted immediately, so
  // their honest observation time is the generation time — small per-sequence
  // spacing keeps ordering human-readable without crossing the backward bound.
  const measurementRunStart = Date.now();
  const measurementObservedAt = (sequence: number) =>
    new Date(measurementRunStart + sequence * 1_000).toISOString();
  const ingestDogfoodMeasurement = async (argsIn: {
    shipmentId: string;
    assetRef: ReturnType<typeof shipmentAssetRef>;
    value: string;
  }) => {
    const entry = await ingestOneMeasurement({
      deps: measurementDeps,
      account: measurementRun.account,
      record: measurementRun.record,
      assetRef: measurementAssetRef(argsIn.assetRef),
      shipmentId: argsIn.shipmentId,
      sequenceNumber: nextMeasurementSequence,
      ...(previousMeasurementHash !== undefined
        ? { previousRecordHash: previousMeasurementHash }
        : {}),
      observedAt: measurementObservedAt(nextMeasurementSequence),
      value: argsIn.value,
    });
    measurementReports.push(entry);
    previousMeasurementHash = entry.artifactDigest;
    nextMeasurementSequence += 1;
    return entry;
  };

  const parentMeasurement = await ingestDogfoodMeasurement({
    shipmentId,
    assetRef: parentRef,
    value: "-2.500",
  });
  log("parent measurement ingested and artifact-reread verified");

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
    deviceAddress: DEVICE,
    policyRef: POLICY,
    measurementEvidence: [parentMeasurement.econEvidenceRef],
  });
  log("parent custody lifecycle written");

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
    const childValues = i === 0 ? ["-2.400", "-2.375"] : ["-1.900", "-1.875"];
    const childMeasurements = [];
    for (const value of childValues) {
      childMeasurements.push(await ingestDogfoodMeasurement({
        shipmentId: childId,
        assetRef: childRefs[i]!,
        value,
      }));
    }
    measurementEvidenceByShipment.set(
      childId,
      childMeasurements.map((entry) => entry.econEvidenceRef),
    );
    log(`child measurement series ingested: ${childId}`);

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
        deviceAddress: DEVICE,
        policyRef: POLICY,
        measurementEvidence: measurementEvidenceByShipment.get(childId) ?? [],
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
      deviceAddress: DEVICE,
      policyRef: POLICY,
      measurementEvidence: measurementEvidenceByShipment.get(childId) ?? [],
    });
    log(`child custody lifecycle written: ${childId}`);

    commitmentReports.push(await anchorChildMeasurementCommitment({
      childId,
      db,
      registry,
      resolver,
      signer,
      commitments,
      anchors,
      anchorer,
      projector,
      measurementEvidence: measurementEvidenceByShipment.get(childId) ?? [],
      measurementReports,
      local: LOCAL,
      chainId: chain.id,
      policyDefinition: POLICY_DEF,
      policyDefinitionHash: POLICY_DEF_HASH,
      explorerTx: (txHash) => net.explorerTx(txHash as `0x${string}`),
    }));
  }

  await Promise.race([
    anchorer.drainNotify(),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);

  const report = {
    mode: LOCAL ? "local-mock-anchor-measurement" : SEED_ONLY ? "live-seed-only-measurement-no-anchors" : "live-testnet-anchor-measurement",
    testDataMarker: "DEVIN-TEST",
    auditGateCaveat: "D-240-Q19 parallel Devin audit passed; Arc/external confirmation remains deferred audit debt",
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
    measurements: {
      synthetic: true,
      testDataMarker: "DEVIN-TEST",
      realSensorClaim: false,
      device: {
        serial: MEASUREMENT_SERIAL,
        signingAddress: measurementRun.account.address,
        ephemeralLocalKey: measurementRun.ephemeralLocalKey,
        registryNote: measurementRun.record.note ?? null,
      },
      property: MEASUREMENT_PROPERTY,
      unit: MEASUREMENT_UNIT,
      stream: {
        startSequence: streamStart.nextSequence,
        endSequence: nextMeasurementSequence - 1,
        initialPreviousRecordHash: streamStart.previousRecordHash ?? null,
        finalPreviousRecordHash: previousMeasurementHash ?? null,
      },
      evidenceRebuildBitStable: measurementReports.every((entry) => entry.evidenceRebuildBitStable),
      trustLevelSemantics: "assessedTrustLevel is server-assessed at ingest; payload trustLevel is declared audit data only",
      entries: measurementReports,
    },
    commitments: commitmentReports,
    custodyLedgerMode: "canonical econ-events via shipment helpers + InMemoryHopExecutor; no escrow-spend claim",
    timings: { totalMs: Date.now() - t0 },
  };
  const reportPath = `.data/e2e/measurement-lineage-report-${shipmentId}.json`;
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
