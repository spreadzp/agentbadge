/** SLICE-246-3: generic Delegation types + store/resolution contracts. */
import type { ActorRef, Delegation, DelegationScope, ResolvedDelegation } from "../types";

export type { ActorRef, Delegation, DelegationScope, ResolvedDelegation } from "../types";

export const DELEGATION_REASON = {
  MISSING: "delegation_missing",
  BROKEN: "delegation_chain_broken",
  CYCLE: "delegation_cycle",
  DEPTH: "delegation_depth_exceeded",
} as const;
export type DelegationDenialCode = (typeof DELEGATION_REASON)[keyof typeof DELEGATION_REASON];

export interface DelegationDenial {
  code: DelegationDenialCode;
  message: string;
}

export type DelegationResolution =
  | { granted: true; chain: ResolvedDelegation[] }
  | { denied: true; reason: DelegationDenial };

export interface RevokeDelegationOptions {
  cascade?: boolean;
  revokedAt?: string;
}

/** Async storage contract shared by memory and database-backed implementations. */
export interface DelegationStore {
  grant(delegation: Delegation): Promise<Delegation>;
  get(delegationId: string): Promise<Delegation | undefined>;
  listByDelegator(delegator: ActorRef): Promise<Delegation[]>;
  listByDelegate(delegate: ActorRef): Promise<Delegation[]>;
  revoke(delegationId: string, options?: RevokeDelegationOptions): Promise<Delegation[]>;
}

export class DelegationStoreError extends Error {
  readonly code: "delegation_invalid" | "delegation_exists";
  constructor(code: "delegation_invalid" | "delegation_exists", message: string) {
    super(message);
    this.name = "DelegationStoreError";
    this.code = code;
  }
}

export const canonicalActorKey = (actor: ActorRef): string => {
  const refs = actor.externalReferences
    .map((r) => [r.namespace, r.referenceType, r.value])
    .sort();
  return JSON.stringify([actor.type, refs]);
};

export const sameActor = (a: ActorRef, b: ActorRef): boolean =>
  canonicalActorKey(a) === canonicalActorKey(b);

const wildcard = (value: string | undefined): boolean => value === undefined;

/** Required-scope matching: action/domain additionally accept literal '*'. */
export function delegationScopeMatches(
  granted: DelegationScope,
  required: DelegationScope,
): boolean {
  if (!wildcard(granted.processInstanceId) && granted.processInstanceId !== required.processInstanceId) return false;
  if (!wildcard(granted.stepId) && granted.stepId !== required.stepId) return false;
  if (granted.domain !== undefined && granted.domain !== "*" && granted.domain !== required.domain) return false;
  if (granted.action !== undefined && granted.action !== "*" && granted.action !== required.action) return false;
  return true;
}

/** Parent scope must cover the child scope; children may narrow but never widen. */
export function delegationScopeCovers(
  parent: DelegationScope,
  child: DelegationScope,
): boolean {
  const exactAxis = (p: string | undefined, c: string | undefined): boolean =>
    p === undefined || c === p;
  const wildAxis = (p: string | undefined, c: string | undefined): boolean =>
    p === undefined || p === "*" || c === p;
  return (
    exactAxis(parent.processInstanceId, child.processInstanceId) &&
    exactAxis(parent.stepId, child.stepId) &&
    wildAxis(parent.domain, child.domain) &&
    wildAxis(parent.action, child.action)
  );
}
