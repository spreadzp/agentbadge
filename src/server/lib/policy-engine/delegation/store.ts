/** SLICE-246-3: validating in-memory Delegation store (D-143 fallback). */
import { DelegationSchema, type Delegation } from "../types";
import {
  DelegationStoreError,
  canonicalActorKey,
  delegationScopeCovers,
  type DelegationStore,
  type ActorRef,
  type RevokeDelegationOptions,
} from "./types";

const validTime = (value: string | undefined): boolean => {
  if (value === undefined) return true;
  return !Number.isNaN(new Date(value).getTime());
};

const clone = (d: Delegation): Delegation => structuredClone(d);

const byId = (a: Delegation, b: Delegation): number =>
  a.delegationId.localeCompare(b.delegationId);

export class InMemoryDelegationStore implements DelegationStore {
  private readonly rows = new Map<string, Delegation>();

  /** Seeds are for tests/hydration of legacy rows and intentionally skip grant-time chain validation. */
  constructor(seed: readonly Delegation[] = []) {
    this.seed(seed);
  }

  seed(rows: readonly Delegation[]): void {
    for (const row of rows) this.rows.set(row.delegationId, clone(row));
  }

  async grant(delegation: Delegation): Promise<Delegation> {
    const parsed = DelegationSchema.safeParse(delegation);
    if (!parsed.success || !validTime(delegation.expiresAt) || !validTime(delegation.createdAt) || !validTime(delegation.revokedAt)) {
      throw new DelegationStoreError("delegation_invalid", "delegation shape, scope or timestamps are invalid");
    }
    const row = clone(parsed.data);
    if (this.rows.has(row.delegationId)) {
      throw new DelegationStoreError("delegation_exists", `delegation ${row.delegationId} already exists`);
    }
    if (row.issuedByDelegationId) await this.validateRedelegation(row);
    this.rows.set(row.delegationId, row);
    return clone(row);
  }

  private async validateRedelegation(row: Delegation): Promise<void> {
    const parent = this.rows.get(row.issuedByDelegationId ?? "");
    if (!parent) {
      throw new DelegationStoreError("delegation_invalid", "issuedByDelegationId references an unknown delegation");
    }
    if (!parent.mayRedelegate) {
      throw new DelegationStoreError("delegation_invalid", "parent delegation does not allow redelegation");
    }
    if (canonicalActorKey(parent.delegate) !== canonicalActorKey(row.delegator)) {
      throw new DelegationStoreError("delegation_invalid", "redelegation issuer must be the parent delegate");
    }
    if (!delegationScopeCovers(parent.scope, row.scope)) {
      throw new DelegationStoreError("delegation_invalid", "child delegation widens the parent scope");
    }
  }

  async get(delegationId: string): Promise<Delegation | undefined> {
    const row = this.rows.get(delegationId);
    return row ? clone(row) : undefined;
  }

  async listByDelegator(delegator: ActorRef): Promise<Delegation[]> {
    const key = canonicalActorKey(delegator);
    return [...this.rows.values()]
      .filter((row) => canonicalActorKey(row.delegator) === key)
      .sort(byId)
      .map(clone);
  }

  async listByDelegate(delegate: ActorRef): Promise<Delegation[]> {
    const key = canonicalActorKey(delegate);
    return [...this.rows.values()]
      .filter((row) => canonicalActorKey(row.delegate) === key)
      .sort(byId)
      .map(clone);
  }

  async revoke(delegationId: string, options: RevokeDelegationOptions = {}): Promise<Delegation[]> {
    const target = this.rows.get(delegationId);
    if (!target) return [];
    const ids = [delegationId];
    if (options.cascade) {
      for (let i = 0; i < ids.length; i += 1) {
        const parentId = ids[i];
        for (const row of [...this.rows.values()].sort(byId)) {
          if (row.issuedByDelegationId === parentId && !ids.includes(row.delegationId)) {
            ids.push(row.delegationId);
          }
        }
      }
    }
    const revokedAt = options.revokedAt ?? new Date().toISOString();
    const out: Delegation[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row) continue;
      row.revokedAt = revokedAt;
      out.push(clone(row));
    }
    return out.sort(byId);
  }
}
