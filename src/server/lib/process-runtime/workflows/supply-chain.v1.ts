/**
 * SLICE-245-4/245-7/245-9 (EPIC-245): supply-chain lifecycle
 * workflow — canonical single-hop def + per-hop factory.
 *
 *   offer → (accept-i → handoff-i → gate-i → settle-i → verify-i)×hops
 *
 * 245-9 audit H-1: gate state is keyed by stepId, so a SHARED `gate`
 * step would run once for all hops — the factory gives every hop its
 * own stepIds, and each step pins `config.hopIndex` (the adapter
 * rejects a command naming another hop — hop-scope binding H-1).
 * Different hop counts are different definitions, so the version
 * encodes the shape: `1.0.0` = canonical 1-hop, `1.0.0-h{N}` = N hops.
 * `ensureSupplyChainWorkflow` registers the derived def (deterministic
 * builder → identical re-register is idempotent, never a conflict).
 */
import { registerDefinition } from "./registry";
import type { RuntimeProcessStep, RuntimeWorkflowDefinition } from "../types";

export const SUPPLY_CHAIN_WORKFLOW_ID = "supply-chain";
export const SUPPLY_CHAIN_V1_VERSION = "1.0.0";
export const supplyChainVersion = (hops: number): string =>
  hops === 1 ? SUPPLY_CHAIN_V1_VERSION : `1.0.0-h${hops}`;

const HOPS_MAX = 64;

const hopSteps = (i: number, prev: string): RuntimeProcessStep[] => {
  const hop = { hopIndex: i };
  const names = {
    accept: `accept-${i}`,
    handoff: `handoff-${i}`,
    gate: `gate-${i}`,
    settle: `settle-${i}`,
    verify: `verify-${i}`,
  } as const;
  const s = (
    stepId: string,
    stepType: string,
    dependsOn: string[],
  ): RuntimeProcessStep => ({ stepId, stepType, dependsOn, policyRefs: [], config: hop });
  return [
    s(names.accept, "supply-chain.accept", [prev]),
    s(names.handoff, "supply-chain.handoff", [names.accept]),
    s(names.gate, "system.gate", [names.handoff]),
    s(names.settle, "supply-chain.settle", [names.gate]),
    s(names.verify, "supply-chain.verify", [names.settle]),
  ];
};

export function buildSupplyChainWorkflow(hops: number): RuntimeWorkflowDefinition {
  if (!Number.isInteger(hops) || hops < 1 || hops > HOPS_MAX) {
    throw new RangeError(`supply-chain hops must be 1..${HOPS_MAX}`);
  }
  const steps: RuntimeProcessStep[] = [
    {
      stepId: "offer",
      stepType: "supply-chain.offer",
      dependsOn: [],
      policyRefs: [],
    },
  ];
  // The 1-hop shape keeps the UN-suffixed stepIds (accept/handoff/…)
  // so `1.0.0` stays the canonical def it always was; multi-hop gets
  // accept-i / … / verify-i per hop (audit H-1).
  if (hops === 1) {
    const [accept, handoff, gate, settle, verify] = hopSteps(0, "offer");
    steps.push(
      { ...accept, stepId: "accept" },
      { ...handoff, stepId: "handoff", dependsOn: ["accept"] },
      { ...gate, stepId: "gate", dependsOn: ["handoff"] },
      { ...settle, stepId: "settle", dependsOn: ["gate"] },
      { ...verify, stepId: "verify", dependsOn: ["settle"] },
    );
  } else {
    let prev = "offer";
    for (let i = 0; i < hops; i++) {
      const leg = hopSteps(i, prev);
      steps.push(...leg);
      prev = `verify-${i}`;
    }
  }
  return {
    workflowId: SUPPLY_CHAIN_WORKFLOW_ID,
    version: supplyChainVersion(hops),
    domain: "supply-chain",
    steps,
  };
}

/** Canonical 1-hop definition — registered at module import. */
export const SUPPLY_CHAIN_V1: RuntimeWorkflowDefinition =
  buildSupplyChainWorkflow(1);

/**
 * Register the def for `hops` if absent — deterministic builder ⇒ a
 * repeat call re-registers identical content (idempotent, never a
 * VERSION_CONFLICT). Returns the definition for convenience.
 */
export function ensureSupplyChainWorkflow(
  hops: number,
): RuntimeWorkflowDefinition | undefined {
  const def = buildSupplyChainWorkflow(hops);
  const r = registerDefinition(def);
  return r.ok ? def : undefined;
}

registerDefinition(SUPPLY_CHAIN_V1);
