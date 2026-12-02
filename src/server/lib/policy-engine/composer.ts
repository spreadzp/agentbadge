/**
 * SLICE-246-2 (D-246-Q3): deterministic worst-severity composition.
 * Every input decision contributes audit reasons; output ordering is canonical
 * so policyRefs order cannot become a semantic input.
 */
import type { ActorRef, Obligation, PolicyDecision, PolicyReason } from "./types";

const SYSTEM_POLICY_ID = "policy-engine";
const SYSTEM_POLICY_VERSION = "1.0.0";

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const canonicalJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.keys(x)
          .sort()
          .reduce(
            (o: Record<string, unknown>, k) => {
              o[k] = (x as Record<string, unknown>)[k];
              return o;
            },
            Object.create(null) as Record<string, unknown>,
          )
      : x,
  );

const reasonKey = (r: PolicyReason): string =>
  [r.code, r.policyId, r.policyVersion, r.message].join("\u0000");

const obligationKey = (o: Obligation): string => `${o.code}\u0000${canonicalJson(o.params)}`;

const actorKey = (actor: ActorRef): string => {
  const refs = actor.externalReferences
    .map((r) => `${r.namespace}#${r.referenceType}#${r.value}`)
    .sort()
    .join("|");
  return `${actor.type}#${refs}`;
};

function mergeReasons(decisions: readonly PolicyDecision[]): PolicyReason[] {
  const byCode = new Map<string, PolicyReason>();
  for (const d of decisions) {
    for (const r of d.reasons) {
      const prev = byCode.get(r.code);
      if (!prev || reasonKey(r) < reasonKey(prev)) byCode.set(r.code, r);
    }
  }
  return [...byCode.values()].sort((a, b) => compareStrings(a.code, b.code));
}

function mergeObligations(decisions: readonly PolicyDecision[]): Obligation[] {
  const byCode = new Map<string, Obligation>();
  for (const d of decisions) {
    if (d.kind !== "ALLOW") continue;
    for (const o of d.obligations) {
      const prev = byCode.get(o.code);
      if (!prev || obligationKey(o) < obligationKey(prev)) byCode.set(o.code, o);
    }
  }
  return [...byCode.values()].sort((a, b) => compareStrings(a.code, b.code));
}

function deterministicApprover(
  approvals: readonly Extract<PolicyDecision, { kind: "REQUIRE_APPROVAL" }>[],
): ActorRef {
  const best = approvals
    .map((d) => ({ key: actorKey(d.approver), approver: d.approver }))
    .sort((a, b) => compareStrings(a.key, b.key))[0];
  if (!best) throw new Error("deterministicApprover requires a non-empty input");
  return best.approver;
}

/** Compose all evaluated decisions; empty input is never silent success. */
export function composePolicyDecisions(decisions: readonly PolicyDecision[]): PolicyDecision {
  if (decisions.length === 0) {
    return {
      kind: "ALLOW",
      reasons: [
        {
          code: "no_policies",
          message: "no policies are registered for this step",
          policyId: SYSTEM_POLICY_ID,
          policyVersion: SYSTEM_POLICY_VERSION,
        },
      ],
      obligations: [],
    };
  }

  const reasons = mergeReasons(decisions);
  if (decisions.some((d) => d.kind === "DENY")) {
    return { kind: "DENY", reasons };
  }

  const approvals = decisions.filter(
    (d): d is Extract<PolicyDecision, { kind: "REQUIRE_APPROVAL" }> =>
      d.kind === "REQUIRE_APPROVAL",
  );
  if (approvals.length > 0) {
    return {
      kind: "REQUIRE_APPROVAL",
      reasons,
      approver: deterministicApprover(approvals),
    };
  }

  return {
    kind: "ALLOW",
    reasons,
    obligations: mergeObligations(decisions),
  };
}
