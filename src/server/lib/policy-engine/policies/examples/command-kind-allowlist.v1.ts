/** Example pure policy: command-kind allowlist driven by preloaded step facts. */
import type { PartialDecision, PolicyEvalCtx } from "../../types";
import type { PolicyDefinition } from "../types";

export const commandKindAllowlistV1: PolicyDefinition = {
  policyId: "command-kind-allowlist",
  version: "1.0.0",
  declares: {},
  evaluate(ctx: PolicyEvalCtx): PartialDecision {
    const raw = ctx.stepState?.facts?.allowedKinds;
    const allowed = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
    if (allowed.length === 0) {
      return {
        kind: "ALLOW",
        reasons: [
          {
            code: "command_kind_unrestricted",
            message: "step facts do not define a command-kind allowlist",
          },
        ],
        obligations: [],
      };
    }
    if (!allowed.includes(ctx.command.kind)) {
      return {
        kind: "DENY",
        reasons: [
          {
            code: "command_kind_not_allowed",
            message: `command kind ${ctx.command.kind} is outside the step allowlist`,
          },
        ],
      };
    }
    return {
      kind: "ALLOW",
      reasons: [{ code: "command_kind_allowed", message: "command kind is in the step allowlist" }],
      obligations: [],
    };
  },
};
