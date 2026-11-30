/**
 * SLICE-245-4/245-7 (EPIC-245, D-245-Q5/Q10): first registered
 * workflow — supply-chain linear lifecycle. Steps map to the
 * existing econ-ledger functions via the wrap adapter (245-7):
 *   offer   → createShipment
 *   accept  → acceptShipment
 *   handoff → handoffHop
 *   gate    → system.gate seam (stub — real gate model with 244)
 *   settle  → settleHop
 *   verify  → verifyHop
 * Per-hop iterations arrive as per-hop commands against these step
 * types (hopIndex in payload); the DAG stays the canonical linear
 * shape. Money guards stay inside the domain functions (D-245-Q10).
 */
import type { RuntimeWorkflowDefinition } from "../types";

export const SUPPLY_CHAIN_V1: RuntimeWorkflowDefinition = {
  workflowId: "supply-chain",
  version: "1.0.0",
  domain: "supply-chain",
  steps: [
    {
      stepId: "offer",
      stepType: "supply-chain.offer",
      dependsOn: [],
      policyRefs: [],
    },
    {
      stepId: "accept",
      stepType: "supply-chain.accept",
      dependsOn: ["offer"],
      policyRefs: [],
    },
    {
      stepId: "handoff",
      stepType: "supply-chain.handoff",
      dependsOn: ["accept"],
      policyRefs: [],
    },
    {
      // 244 gate-model seam — a stub step today (provider absent →
      // fail-closed GATE_PROVIDER_UNCONFIGURED); the real quality-gate
      // plugs in as a GatePort without a workflow change.
      stepId: "gate",
      stepType: "system.gate",
      dependsOn: ["handoff"],
      policyRefs: [],
    },
    {
      stepId: "settle",
      stepType: "supply-chain.settle",
      dependsOn: ["gate"],
      policyRefs: [],
    },
    {
      stepId: "verify",
      stepType: "supply-chain.verify",
      dependsOn: ["settle"],
      policyRefs: [],
    },
  ],
};
