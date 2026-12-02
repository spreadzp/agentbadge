/** SLICE-246-3: bounded deterministic delegation-chain resolution. */
import type { Delegation, DelegationScope, ResolvedDelegation } from "../types";
import {
  DELEGATION_REASON,
  canonicalActorKey,
  sameActor,
  delegationScopeCovers,
  delegationScopeMatches,
  type DelegationDenial,
  type DelegationResolution,
  type DelegationStore,
} from "./types";

export interface ResolveDelegationOptions {
  maxDepth?: number;
  now?: string;
  /** Optional authority root filter used by command checks; resolution itself remains generic. */
  rootDelegator?: Parameters<DelegationStore["listByDelegate"]>[0];
}

const ms = (value: string): number => new Date(value).getTime();
const active = (row: Delegation, nowMs: number): boolean =>
  row.revokedAt === undefined && (row.expiresAt === undefined || ms(row.expiresAt) > nowMs);

const denial = (code: DelegationDenial["code"], message: string): DelegationResolution => ({
  denied: true,
  reason: { code, message },
});

const granted = (rows: Delegation[]): DelegationResolution => ({
  granted: true,
  chain: rows.map((delegation, i): ResolvedDelegation => ({ delegation, chainDepth: i + 1 })),
});

interface ChainCheck {
  rows?: Delegation[];
  failure?: DelegationDenial;
}

async function validateChain(
  leaf: Delegation,
  store: DelegationStore,
  maxDepth: number,
  nowMs: number,
): Promise<ChainCheck> {
  const rows = [leaf];
  const seen = new Set([leaf.delegationId]);
  if (!active(leaf, nowMs)) {
    return { failure: { code: DELEGATION_REASON.BROKEN, message: `delegation ${leaf.delegationId} is revoked or expired` } };
  }
  let current = leaf;
  while (current.issuedByDelegationId) {
    const parent = await store.get(current.issuedByDelegationId);
    if (!parent || !active(parent, nowMs) || !parent.mayRedelegate) {
      return { failure: { code: DELEGATION_REASON.BROKEN, message: `parent of delegation ${current.delegationId} is missing, inactive or non-redelegable` } };
    }
    if (canonicalActorKey(parent.delegate) !== canonicalActorKey(current.delegator)) {
      return { failure: { code: DELEGATION_REASON.BROKEN, message: `delegation ${current.delegationId} issuer is not the parent delegate` } };
    }
    if (!delegationScopeCovers(parent.scope, current.scope)) {
      return { failure: { code: DELEGATION_REASON.BROKEN, message: `delegation ${current.delegationId} widens its parent scope` } };
    }
    if (seen.has(parent.delegationId)) {
      return { failure: { code: DELEGATION_REASON.CYCLE, message: `delegation chain contains cycle at ${parent.delegationId}` } };
    }
    if (rows.length >= maxDepth) {
      return { failure: { code: DELEGATION_REASON.DEPTH, message: `delegation chain exceeds maxDepth ${maxDepth}` } };
    }
    seen.add(parent.delegationId);
    rows.unshift(parent);
    current = parent;
  }
  return { rows };
}

/** Resolve actor authority; a valid chain is ordered root delegator → leaf delegate. */
export async function resolveDelegation(
  actor: Parameters<DelegationStore["listByDelegate"]>[0],
  requiredScope: DelegationScope,
  store: DelegationStore,
  options: ResolveDelegationOptions = {},
): Promise<DelegationResolution> {
  const maxDepth = Math.max(1, Math.floor(options.maxDepth ?? 2));
  const nowMs = ms(options.now ?? new Date().toISOString());
  const candidates = (await store.listByDelegate(actor))
    .filter((row) => delegationScopeMatches(row.scope, requiredScope))
    .sort((a, b) => a.delegationId.localeCompare(b.delegationId));
  const failures = new Map<string, DelegationDenial>();
  for (const leaf of candidates) {
    const checked = await validateChain(leaf, store, maxDepth, nowMs);
    if (checked.rows) {
      const root = checked.rows[0]?.delegator;
      if (!options.rootDelegator || (root && sameActor(root, options.rootDelegator))) {
        return granted(checked.rows);
      }
      continue;
    }
    if (checked.failure) failures.set(checked.failure.code, checked.failure);
  }
  for (const code of [DELEGATION_REASON.CYCLE, DELEGATION_REASON.DEPTH, DELEGATION_REASON.BROKEN] as const) {
    const failure = failures.get(code);
    if (failure) return denial(failure.code, failure.message);
  }
  return denial(DELEGATION_REASON.MISSING, "no active delegation covers the actor and required scope");
}
