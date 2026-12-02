/**
 * SLICE-246-2 (D-246-Q2): versioned code registry of pure policy objects.
 * Registration validates shape once, freezes the shared object, and rejects
 * silent replacement of an existing (policyId, version).
 */
import { z } from "zod";

import type { PolicyDefinition, PolicyRegistryReader, PolicySummary } from "./types";

export const POLICY_REGISTRY_REJECT = {
  INVALID_SCHEMA: "POLICY_INVALID_SCHEMA",
  VERSION_CONFLICT: "POLICY_VERSION_CONFLICT",
} as const;
export type PolicyRegistryRejectCode =
  (typeof POLICY_REGISTRY_REJECT)[keyof typeof POLICY_REGISTRY_REJECT];

export interface PolicyRegistrationRejection {
  code: PolicyRegistryRejectCode;
  message: string;
}
export type RegisterPolicyResult =
  | { ok: true; definition: PolicyDefinition }
  | { ok: false; rejection: PolicyRegistrationRejection };

const POLICY_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/;

const DeclaresSchema = z
  .object({
    delegations: z.boolean().optional(),
    spend: z.boolean().optional(),
    consent: z.boolean().optional(),
    escrow: z.boolean().optional(),
  })
  .strict();

const PolicyDefinitionSchema = z
  .object({
    policyId: z.string().min(1).max(128).regex(POLICY_ID_RE),
    version: z.string().min(5).max(32).regex(SEMVER_RE),
    evaluate: z.custom<PolicyDefinition["evaluate"]>(
      (v) => typeof v === "function",
      "evaluate must be a synchronous pure function",
    ),
    declares: DeclaresSchema,
  })
  .strict();

const defs = new Map<string, PolicyDefinition>();
const key = (policyId: string, version: string): string => `${policyId}@${version}`;

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const bound = (s: string, n = 240): string => s.replace(ECHO_BAD, "").slice(0, n);

/** Local WeakSet-guarded deep freeze; functions are values, not evaluated. */
function deepFreeze<T>(value: T): T {
  const seen = new Set<unknown>();
  const walk = (v: unknown): void => {
    if (!v || typeof v !== "object" || seen.has(v) || Object.isFrozen(v)) return;
    seen.add(v);
    for (const k of Object.getOwnPropertyNames(v)) {
      walk((v as Record<string, unknown>)[k]);
    }
    Object.freeze(v);
  };
  walk(value);
  return value;
}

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

const comparable = (def: PolicyDefinition): string =>
  canonicalJson({
    policyId: def.policyId,
    version: def.version,
    declares: def.declares,
  });

/** Register an immutable policy version. `raw` is untrusted caller input. */
export function registerPolicy(raw: unknown): RegisterPolicyResult {
  const parsed = PolicyDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return {
      ok: false,
      rejection: { code: POLICY_REGISTRY_REJECT.INVALID_SCHEMA, message: bound(msg) },
    };
  }
  const input = parsed.data as PolicyDefinition;
  const k = key(input.policyId, input.version);
  const prev = defs.get(k);
  if (prev) {
    if (prev.evaluate === input.evaluate && comparable(prev) === comparable(input)) {
      return { ok: true, definition: prev };
    }
    return {
      ok: false,
      rejection: {
        code: POLICY_REGISTRY_REJECT.VERSION_CONFLICT,
        message: `policy ${k} already registered with different content — bump version`,
      },
    };
  }
  const frozen = deepFreeze(input);
  defs.set(k, frozen);
  return { ok: true, definition: frozen };
}

export function getPolicy(policyId: string, version: string): PolicyDefinition | undefined {
  return defs.get(key(policyId, version));
}

export function listPolicies(): PolicySummary[] {
  return [...defs.values()]
    .map((d) => ({ policyId: d.policyId, version: d.version, declares: d.declares }))
    .sort((a, b) => compareStrings(key(a.policyId, a.version), key(b.policyId, b.version)));
}

export const policyRegistryReader: PolicyRegistryReader = { getPolicy };

/** Test seam — module singletons must not be reset in production. */
export function resetPolicies(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("resetPolicies is a test seam");
  }
  defs.clear();
}
