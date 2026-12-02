import type { AgentReadinessRule } from "../rule.schema";
export const AB037: AgentReadinessRule = {
  rule_id: "AB-037", version: "1.0.0",
  name: "Bazaar service declared",
  category: "bazaar", severity: "low", counted_in_score: true,
  check: { type: "semantic_validation", semantic: "x402_bazaar_service", sources: ["x402"] },
  fix: { eligible: true, type: "assisted", note: "Add at least one service with bazaar metadata to x402.json" },
};
