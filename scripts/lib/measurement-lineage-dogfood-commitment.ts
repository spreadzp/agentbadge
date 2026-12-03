/** Child custody evidence → verified transition commitment → anchor helper. */
import { writeFileSync } from "node:fs";
import type { Database } from "@agentbadge/database";
import type { EvidenceRefWrite } from "@agentbadge/econ-events";
import { seqFor } from "../../src/server/lib/econ-ledger/supply-chain/state";
import type { createAdapterRegistry } from "../../src/server/lib/process/adapters";
import type { EconomicEventLike } from "../../src/server/lib/process/adapters/types";
import type { createActorResolver } from "../../src/server/lib/process/resolver/actor-resolver";
import { buildCandidate } from "../../src/server/lib/process/commitment/candidate";
import { verifyCandidate } from "../../src/server/lib/process/commitment/verification";
import { createCommitment } from "../../src/server/lib/process/commitment/create";
import type { createCommitmentSigner } from "../../src/server/lib/process/commitment/commitment-signer";
import type { createCommitmentAnchorer } from "../../src/server/lib/process/commitment/anchor-outbox";
import type { CommitmentAnchorStore } from "../../src/server/lib/process/commitment/anchor-store";
import type { CommitmentStore } from "../../src/server/lib/process/commitment/store";
import type { commitmentProjector } from "../../src/server/lib/process/commitment/projection";
import { measurementEvidenceRootOf } from "../../src/server/lib/process/measurement/evidence";
import { fail, log } from "./measurement-lineage-dogfood-common";
import { eventByKey, refOf, waitAnchored } from "./measurement-lineage-dogfood-runtime";
import type { MeasurementReportEntry } from "./measurement-lineage-dogfood-measurements";

export interface ChildCommitmentReport {
  childShipmentId: string;
  commitmentId: string;
  artifactHash: string;
  memoId: string;
  txHash?: string;
  blockNumber?: string;
  explorerTx?: string;
  artifactPath: string;
  created: string;
}

export async function anchorChildMeasurementCommitment(args: {
  childId: string;
  db: Database;
  registry: ReturnType<typeof createAdapterRegistry>;
  resolver: ReturnType<typeof createActorResolver>;
  signer: ReturnType<typeof createCommitmentSigner>;
  commitments: CommitmentStore;
  anchors: CommitmentAnchorStore;
  anchorer: ReturnType<typeof createCommitmentAnchorer>;
  projector: ReturnType<typeof commitmentProjector>;
  measurementEvidence: readonly EvidenceRefWrite[];
  measurementReports: MeasurementReportEntry[];
  local: boolean;
  chainId: number;
  policyDefinition: {
    policyId: string;
    version: string;
    requiredEvidenceTypes: string[];
    allowedTransitions: string[];
  };
  policyDefinitionHash: string;
  explorerTx: (txHash: string) => string;
}): Promise<ChildCommitmentReport> {
  const { childId, db, registry } = args;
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
    resolver: args.resolver,
    policies: { get: async () => ({ definition: args.policyDefinition, policyHash: args.policyDefinitionHash }) },
    chainId: args.chainId,
  });
  if (verification.verdict !== "ACCEPTED") {
    fail(`verifyCandidate ${childId}: ${verification.reasons.map((r) => `${r.code}:${r.message}`).join("; ")}`);
  }
  const handoffEvidence = (handoffEv.payload?.evidence ?? []) as readonly { hash: string }[];
  const handoffEvidenceHashes = new Set(handoffEvidence.map((ref) => ref.hash.toLowerCase()));
  for (const measurementEvidence of args.measurementEvidence) {
    if (!handoffEvidenceHashes.has(measurementEvidence.hash.toLowerCase())) {
      fail(`measurement evidence missing from child handoff payload: ${measurementEvidence.hash}`);
    }
  }
  const expectedEvidenceRoot = measurementEvidenceRootOf(handoffEvidence);
  const created = await createCommitment(verification, {
    signer: args.signer,
    store: args.commitments,
    anchors: args.anchorer,
  });
  if (!created.ok) fail(`createCommitment ${childId}: ${created.code} ${created.message}`);
  const artifact = created.artifact;
  if (artifact.evidenceRoot.value !== expectedEvidenceRoot.value) {
    fail(`commitment evidenceRoot does not match handoff evidence set for ${childId}`);
  }
  for (const entry of args.measurementReports) {
    if (entry.shipmentId === childId) {
      entry.verificationStatus = "artifact-reread-pass; commitment-evidence-included";
    }
  }
  const commitmentId = artifact.commitmentId.value;
  await args.projector.onCreated(artifact, created.storedAt, args.anchors.get(commitmentId));
  const row = await waitAnchored(args.anchorer, args.anchors, commitmentId, args.local);
  const artifactPath = `.data/e2e/artifact-${commitmentId}.json`;
  writeFileSync(artifactPath, JSON.stringify(artifact, null, 2));
  log(`commitment anchored: ${commitmentId}`);
  return {
    childShipmentId: childId,
    commitmentId,
    artifactHash: artifact.artifactHash.value,
    memoId: row.memoId,
    ...(row.txHash !== undefined ? { txHash: row.txHash } : {}),
    ...(row.blockNumber !== undefined ? { blockNumber: row.blockNumber.toString() } : {}),
    ...(row.txHash ? { explorerTx: args.explorerTx(row.txHash) } : {}),
    artifactPath,
    created: created.created,
  };
}
