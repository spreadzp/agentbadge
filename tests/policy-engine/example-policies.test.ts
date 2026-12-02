/** SLICE-246-2 red: small pure example policies shipped with the registry module. */
import { describe, expect, it } from "vitest";

import { commandKindAllowlistV1, evidenceRequiredV1 } from "../../src/server/lib/policy-engine";
import { baseEvalCtx } from "./helpers";

describe("example pure policies", () => {
  it("evidence-required denies a required missing evidence payload", () => {
    const out = evidenceRequiredV1.evaluate(
      baseEvalCtx({
        stepState: { status: "READY", facts: { requiresEvidence: true } },
      }),
    );
    expect(out.kind).toBe("DENY");
    expect(out.reasons[0]?.code).toBe("evidence_missing");
  });

  it("evidence-required allows when evidence is present and emits an obligation", () => {
    const ctx = baseEvalCtx({
      stepState: { status: "READY", facts: { requiresEvidence: true } },
    });
    ctx.command = { ...ctx.command, payload: { evidence: [{ type: "receipt" }] } };
    const out = evidenceRequiredV1.evaluate(ctx);
    expect(out.kind).toBe("ALLOW");
    if (out.kind !== "ALLOW") throw new Error("unreachable");
    expect(out.obligations[0]?.code).toBe("attach_evidence");
  });

  it("command-kind allowlist is driven only by preloaded step facts", () => {
    const denied = commandKindAllowlistV1.evaluate(
      baseEvalCtx({
        stepState: { status: "READY", facts: { allowedKinds: ["CancelStep"] } },
      }),
    );
    expect(denied.kind).toBe("DENY");
    const allowed = commandKindAllowlistV1.evaluate(
      baseEvalCtx({
        stepState: { status: "READY", facts: { allowedKinds: ["CompleteStep"] } },
      }),
    );
    expect(allowed.kind).toBe("ALLOW");
  });
});
