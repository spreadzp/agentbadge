/** Custody ledger lifecycle helper for the SLICE-240-5 measurement dogfood. */
import type { EvidenceRefWrite } from "@agentbadge/econ-events";
import {
  acceptShipment,
  createShipment,
  handoffHop,
  settleHop,
  verifyHop,
} from "../../src/server/lib/econ-ledger/supply-chain/shipment";
import type { ShipmentDeps } from "../../src/server/lib/econ-ledger/supply-chain/types";
import { digestJson } from "./measurement-lineage-dogfood-common";

export interface LifecycleResult {
  weightEvidenceHash: `0x${string}`;
  signatureEvidenceHash: `0x${string}`;
}

export async function writeCustodyLifecycle(argsIn: {
  shipmentId: string;
  client: `0x${string}`;
  receiver: `0x${string}`;
  receiverType: "org" | "agent" | "device";
  amountUsdc: string;
  quantity: string;
  what: string;
  deps: ShipmentDeps;
  deviceAddress: `0x${string}`;
  policyRef: string;
  measurementEvidence?: readonly EvidenceRefWrite[];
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
      { type: "weight", hash: weightEvidenceHash, issuer: { address: argsIn.deviceAddress, type: "device", label: "DEVIN-TEST scale" } },
      { type: "signature", hash: signatureEvidenceHash, issuer: { address: receiver, type: argsIn.receiverType, label: "DEVIN-TEST receiver" } },
      ...(argsIn.measurementEvidence ?? []),
    ],
  );
  await settleHop(sid, 0, amountUsdc, client, receiver, deps, { rail: "other" });
  await verifyHop(sid, 0, "pass", client, receiver, deps, {
    policyRef: argsIn.policyRef,
    verifierVersion: "asset-lineage-e2e/0.1.0",
    evidenceHash: digestJson([weightEvidenceHash, signatureEvidenceHash]),
  });
  return { weightEvidenceHash, signatureEvidenceHash };
}
