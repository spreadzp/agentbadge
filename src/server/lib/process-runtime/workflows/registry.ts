/**
 * SLICE-245-4 (EPIC-245, D-245-Q5): code registry of workflow
 * definitions — versioned TS objects validated against
 * workflow-definition/1 (local mirror, D-245-Q1). A new version is a
 * deploy; there is no DB registry, no import-time trust of callers:
 * every registration re-validates schema + DAG (D-235-6 rules) and
 * immutability — the same (workflowId, version) with different
 * content is rejected, an identical re-register is idempotent.
 */
import { createHash } from "node:crypto";

import {
  RuntimeWorkflowDefinitionSchema,
  type RuntimeWorkflowDefinition,
} from "../types";
import {
  validateRuntimeWorkflow,
  type WorkflowValidationIssue,
} from "../workflow-validation";

export const REGISTRY_REJECT = {
  INVALID_SCHEMA: "WORKFLOW_INVALID_SCHEMA",
  INVALID_DAG: "WORKFLOW_INVALID_DAG",
  VERSION_CONFLICT: "WORKFLOW_VERSION_CONFLICT",
} as const;
export type RegistryRejectCode =
  (typeof REGISTRY_REJECT)[keyof typeof REGISTRY_REJECT];

export interface RegistryRejection {
  code: RegistryRejectCode;
  message: string;
  issues?: WorkflowValidationIssue[];
}
export type RegisterResult =
  | { ok: true; definition: RuntimeWorkflowDefinition }
  | { ok: false; rejection: RegistryRejection };

// Key form is collision-free: workflowId is kebab ([a-z0-9-]) and
// version is semver — neither admits '@'.
const key = (workflowId: string, version: string): string =>
  `${workflowId}@${version}`;

const defs = new Map<string, RuntimeWorkflowDefinition>();

const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const bound = (s: string, n = 200): string =>
  s.replace(ECHO_BAD, "").slice(0, n);

/** R2 M-7: registered definitions are frozen — the registry hands
 *  out shared objects; a caller mutating one must not corrupt the
 *  def for every other instance. R5 M-8: exported for the dispatch
 *  path (seam/executor boundaries freeze shared instances/commands)
 *  — WeakSet-guarded so a cyclic value can't recurse forever. */
export function deepFreeze<T>(v: T): T {
  const seen = new Set<unknown>();
  const walk = (o: unknown): void => {
    if (o && typeof o === "object" && !seen.has(o) && !Object.isFrozen(o)) {
      seen.add(o);
      for (const k of Object.getOwnPropertyNames(o)) {
        walk((o as Record<string, unknown>)[k]);
      }
      Object.freeze(o);
    }
  };
  walk(v);
  return v;
}

/** Stable canonical JSON — content compare for the immutability
 *  rule. R3 nit: `o["__proto__"] = v` silently sets the prototype
 *  (the key is DROPPED) — a def carrying a literal "__proto__" key
 *  would canonicalize identically to one without it. Write into a
 *  null-prototype object so every key survives verbatim. */
export const canonicalJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.keys(x)
          .sort()
          .reduce((o: Record<string, unknown>, k) => {
            o[k] = (x as Record<string, unknown>)[k];
            return o;
          }, Object.create(null) as Record<string, unknown>)
      : x,
  );
const canon = canonicalJson;

/** Definition content hash — pinned into the init row so a redeploy
 *  changing the same (id, version) is detectable per instance
 *  (245-9 audit M-6). */
export function definitionHash(def: RuntimeWorkflowDefinition): string {
  return createHash("sha256").update(canon(def)).digest("hex");
}

/**
 * Register a definition. `raw` is untrusted input — a JSON import is
 * first-class ("независим от создателя"): schema → DAG → immutability,
 * each failure a bounded typed rejection.
 */
export function registerDefinition(raw: unknown): RegisterResult {
  const parsed = RuntimeWorkflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return {
      ok: false,
      rejection: {
        code: REGISTRY_REJECT.INVALID_SCHEMA,
        message: bound(msg),
      },
    };
  }
  const issues = validateRuntimeWorkflow(parsed.data);
  if (issues.length > 0) {
    return {
      ok: false,
      rejection: {
        code: REGISTRY_REJECT.INVALID_DAG,
        message: bound(
          issues
            .slice(0, 3)
            .map((i) => i.message)
            .join("; "),
        ),
        issues,
      },
    };
  }
  const k = key(parsed.data.workflowId, parsed.data.version);
  const prev = defs.get(k);
  if (prev) {
    if (canon(prev) === canon(parsed.data)) {
      return { ok: true, definition: prev }; // identical re-import
    }
    return {
      ok: false,
      rejection: {
        code: REGISTRY_REJECT.VERSION_CONFLICT,
        message: `definition ${k} already registered with different content — bump version`,
      },
    };
  }
  const frozen = deepFreeze(parsed.data);
  defs.set(k, frozen);
  return { ok: true, definition: frozen };
}

export function getDefinition(
  workflowId: string,
  version: string,
): RuntimeWorkflowDefinition | undefined {
  return defs.get(key(workflowId, version));
}

export interface DefinitionSummary {
  workflowId: string;
  version: string;
  domain: string;
  stepCount: number;
}
export function listDefinitions(): DefinitionSummary[] {
  return [...defs.values()].map((d) => ({
    workflowId: d.workflowId,
    version: d.version,
    domain: d.domain,
    stepCount: d.steps.length,
  }));
}

/** Test seam — the registry is a module singleton by design (code
 *  registry); callable only outside production (R2 M-7). */
export function resetDefinitions(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("resetDefinitions is a test seam (R2 M-7)");
  }
  defs.clear();
}
