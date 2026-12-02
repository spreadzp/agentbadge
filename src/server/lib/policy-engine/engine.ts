/**
 * SLICE-246-2: standalone policy evaluator. Resolution/composition are
 * deterministic; every failure mode is fail-closed with typed audit reasons.
 */
import { composePolicyDecisions } from "./composer";
import { policyRegistryReader } from "./policies/registry";
import type { PolicyDefinition, PolicyRegistryReader } from "./policies/types";
import type { EvalContextDeps } from "./assembler";
import type { PolicyPort } from "./ports";
import { POLICY_ERROR, type PolicyErrorCode } from "./errors";
import {
  PartialDecisionSchema,
  PolicyDecisionSchema,
  PolicyEvalCtxSchema,
  type ExecutionCommand,
  type PolicyDecision,
  type PolicyEvalCtx,
  type PolicyReason,
  type PolicyRef,
} from "./types";

const SYSTEM_POLICY_ID = "policy-engine";
const SYSTEM_POLICY_VERSION = "1.0.0";
const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const bound = (s: string, n = 240): string => s.replace(ECHO_BAD, "").slice(0, n);

export interface PolicyEngineDeps extends EvalContextDeps {
  registry?: PolicyRegistryReader;
}

const systemReason = (
  code: PolicyErrorCode | "no_policies",
  message: string,
  policyId = SYSTEM_POLICY_ID,
  policyVersion = SYSTEM_POLICY_VERSION,
): PolicyReason => ({
  code,
  message: bound(message),
  policyId,
  policyVersion,
});

const deny = (
  code: PolicyErrorCode,
  message: string,
  policyId?: string,
  policyVersion?: string,
): PolicyDecision => ({
  kind: "DENY",
  reasons: [systemReason(code, message, policyId, policyVersion)],
});

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const refKey = (ref: PolicyRef): string =>
  [ref.policyId ?? "", ref.version, ref.uri, ref.hash].join("\u0000");

function stampDecision(def: PolicyDefinition, raw: unknown): PolicyDecision | undefined {
  const parsed = PartialDecisionSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const reasons = parsed.data.reasons.map((r) => ({
    ...r,
    policyId: def.policyId,
    policyVersion: def.version,
  }));
  const decision: PolicyDecision =
    parsed.data.kind === "ALLOW"
      ? { kind: "ALLOW", reasons, obligations: parsed.data.obligations }
      : parsed.data.kind === "DENY"
        ? { kind: "DENY", reasons }
        : { kind: "REQUIRE_APPROVAL", reasons, approver: parsed.data.approver };
  return PolicyDecisionSchema.safeParse(decision).success ? decision : undefined;
}

const isThenable = (v: unknown): boolean =>
  !!v &&
  (typeof v === "object" || typeof v === "function") &&
  typeof (v as { then?: unknown }).then === "function";

function evalPolicy(def: PolicyDefinition, ctx: PolicyEvalCtx): PolicyDecision {
  let raw: unknown;
  try {
    raw = def.evaluate(ctx);
  } catch (e) {
    return deny(
      POLICY_ERROR.POLICY_EVAL_ERROR,
      `policy ${def.policyId}@${def.version} threw: ${e instanceof Error ? e.message : String(e)}`,
      def.policyId,
      def.version,
    );
  }
  if (isThenable(raw)) {
    // Do not await or evaluate the promise — it already violates sync purity.
    // Attach a noop rejection handler where possible so a rejected async
    // policy cannot crash the host with an unhandled rejection.
    const catchFn = (raw as { catch?: unknown }).catch;
    if (typeof catchFn === "function") {
      try {
        (raw as { catch: (onRejected: () => void) => unknown }).catch(() => undefined);
      } catch {
        // A malformed foreign thenable is already represented by eval_error.
      }
    }
    return deny(
      POLICY_ERROR.POLICY_EVAL_ERROR,
      `policy ${def.policyId}@${def.version} returned a thenable; policies must be synchronous`,
      def.policyId,
      def.version,
    );
  }
  const stamped = stampDecision(def, raw);
  if (!stamped) {
    return deny(
      POLICY_ERROR.POLICY_EVAL_ERROR,
      `policy ${def.policyId}@${def.version} returned an invalid PartialDecision`,
      def.policyId,
      def.version,
    );
  }
  return stamped;
}

function uniqueSortedRefs(refs: readonly PolicyRef[]): PolicyRef[] {
  const byKey = new Map<string, PolicyRef>();
  for (const ref of refs) {
    const k = refKey(ref);
    if (!byKey.has(k)) byKey.set(k, ref);
  }
  return [...byKey.values()].sort((a, b) => compareStrings(refKey(a), refKey(b)));
}

// Consent uses the sanctioned EPIC-249 stub; escrow absence is a valid
// preloaded state (null), not a missing provider. Delegation/spend are
// different: a declaring policy must not silently run on empty placeholders.
function missingDeclaredProviders(
  defs: readonly PolicyDefinition[],
  deps: EvalContextDeps,
): string[] {
  const missing = new Set<string>();
  for (const def of defs) {
    if (def.declares.delegations && !deps.delegation) missing.add("delegation");
    if (def.declares.spend && !deps.spendCheck) missing.add("spendCheck");
  }
  return [...missing].sort();
}

/** Standalone evaluator implementing the frozen PolicyPort.check contract. */
export class PolicyEngine implements PolicyPort {
  private readonly deps: PolicyEngineDeps;
  private readonly registry: PolicyRegistryReader;

  constructor(deps: PolicyEngineDeps = {}) {
    this.deps = deps;
    this.registry = deps.registry ?? policyRegistryReader;
  }

  check(cmd: ExecutionCommand, ctx: PolicyEvalCtx): PolicyDecision {
    const parsedCtx = PolicyEvalCtxSchema.safeParse(ctx);
    if (!parsedCtx.success) {
      return deny(
        POLICY_ERROR.POLICY_EVAL_ERROR,
        `invalid PolicyEvalCtx for ${cmd.kind}: ${parsedCtx.error.issues
          .slice(0, 2)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      );
    }
    const validCtx = parsedCtx.data;
    const refs = uniqueSortedRefs(validCtx.policyRefs ?? []);
    if (refs.length === 0) return composePolicyDecisions([]);

    const defs: PolicyDefinition[] = [];
    const decisions: PolicyDecision[] = [];
    for (const ref of refs) {
      const def = ref.policyId ? this.registry.getPolicy(ref.policyId, ref.version) : undefined;
      if (!def) {
        decisions.push(
          deny(
            POLICY_ERROR.POLICY_NOT_FOUND,
            `policy ${ref.policyId ?? "<missing>"}@${ref.version} is not registered`,
          ),
        );
      } else {
        defs.push(def);
      }
    }

    const missing = missingDeclaredProviders(defs, this.deps);
    if (missing.length > 0) {
      decisions.push(
        deny(
          POLICY_ERROR.PROVIDER_MISSING,
          `declared preload providers missing: ${missing.join(", ")}`,
        ),
      );
    }

    for (const def of defs) decisions.push(evalPolicy(def, validCtx));
    return composePolicyDecisions(decisions);
  }
}
