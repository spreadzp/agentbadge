/**
 * SLICE-245-4 (EPIC-245, D-245-Q5/Q10): first registered workflow —
 * supply-chain linear lifecycle. Steps map to the existing
 * econ-ledger functions via the wrap adapter (245-7):
 *   offer   → createShipment + acceptShipment
 *   handoff → handoffHop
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
      stepId: "handoff",
      stepType: "supply-chain.handoff",
      dependsOn: ["offer"],
      policyRefs: [],
    },
    {
      stepId: "settle",
      stepType: "supply-chain.settle",
      dependsOn: ["handoff"],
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
