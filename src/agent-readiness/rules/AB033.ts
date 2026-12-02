import type { AgentReadinessRule } from "../rule.schema";
export const AB033: AgentReadinessRule = {
  rule_id: "AB-033", version: "1.0.0",
  name: "Recipient (payTo) specified",
  category: "payments", severity: "high", counted_in_score: true,
  check: { type: "semantic_validation", semantic: "x402_field_payto", sources: ["x402"] },
  fix: { eligible: true, type: "deterministic", note: "Add payTo field to x402.json or live accepts" },
};
