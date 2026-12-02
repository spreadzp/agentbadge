/** SLICE-246-3: database-package backend adapter + D-143 fallback picker. */
import { DelegationSchema, type Delegation } from "../types";
import { InMemoryDelegationStore } from "./store";
import type { DelegationStore, RevokeDelegationOptions } from "./types";

interface UnknownDelegationStore {
  grant(delegation: unknown): Promise<unknown>;
  get(delegationId: string): Promise<unknown>;
  listByDelegator(delegator: unknown): Promise<unknown[]>;
  listByDelegate(delegate: unknown): Promise<unknown[]>;
  revoke(delegationId: string, options?: RevokeDelegationOptions): Promise<unknown[]>;
}

const parse = (value: unknown): Delegation => {
  const out = DelegationSchema.safeParse(value);
  if (!out.success) throw new Error(`invalid persisted Delegation row: ${out.error.issues[0]?.message ?? "shape mismatch"}`);
  return out.data;
};

const parseMaybe = (value: unknown): Delegation | undefined =>
  value === undefined || value === null ? undefined : parse(value);

/** Narrow the database package's loose JSON-facing rows back to the policy contract. */
export function adaptDatabaseDelegationStore(store: UnknownDelegationStore): DelegationStore {
  return {
    async grant(delegation) {
      return parse(await store.grant(delegation));
    },
    async get(delegationId) {
      return parseMaybe(await store.get(delegationId));
    },
    async listByDelegator(delegator) {
      return (await store.listByDelegator(delegator)).map(parse);
    },
    async listByDelegate(delegate) {
      return (await store.listByDelegate(delegate)).map(parse);
    },
    async revoke(delegationId, options) {
      return (await store.revoke(delegationId, options)).map(parse);
    },
  };
}

let sharedMemoryFallback: InMemoryDelegationStore | undefined;

/** D-143 picker: database-backed store when present, shared memory fallback otherwise. */
export function pickPolicyDelegationStore(
  database: { delegations?: unknown } | null | undefined,
  fallback?: DelegationStore,
): DelegationStore {
  const repo = database?.delegations as unknown as UnknownDelegationStore | undefined;
  if (repo) return adaptDatabaseDelegationStore(repo);
  return fallback ?? (sharedMemoryFallback ??= new InMemoryDelegationStore());
}
