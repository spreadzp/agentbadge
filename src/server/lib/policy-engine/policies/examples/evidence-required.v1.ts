/** Example pure policy: domain evidence requirement driven by preload facts. */
import type { PartialDecision, PolicyEvalCtx } from "../../types";
import type { PolicyDefinition } from "../types";

export const evidenceRequiredV1: PolicyDefinition = {
  policyId: "evidence-required",
  version: "1.0.0",
  declares: {},
  evaluate(ctx: PolicyEvalCtx): PartialDecision {
    const required = ctx.stepState?.facts?.requiresEvidence === true;
    if (!required) {
      return {
        kind: "ALLOW",
        reasons: [{ code: "evidence_not_required", message: "step does not require evidence" }],
        obligations: [],
      };
    }
    const evidence = ctx.command.payload.evidence;
    const present = Array.isArray(evidence)
      ? evidence.length > 0
      : evidence !== undefined && evidence !== null;
    if (!present) {
      return {
        kind: "DENY",
        reasons: [
          { code: "evidence_missing", message: "step requires a non-empty evidence payload" },
        ],
      };
    }
    return {
      kind: "ALLOW",
      reasons: [{ code: "evidence_present", message: "required evidence payload is present" }],
      obligations: [{ code: "attach_evidence", params: { source: "command.payload.evidence" } }],
    };
  },
};
