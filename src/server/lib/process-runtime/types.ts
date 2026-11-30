/**
 * SLICE-245-1 (EPIC-245, D-245-Q1): process-runtime kernel — local
 * runtime types, names 1:1 by schema-axis `process/1`.
 *
 * The server does NOT link @agentbadge/process-contracts (D-235-12):
 * the zod schemas below MIRROR packages/process-contracts/src/v1
 * (bounds/regexes copied verbatim, kept in lockstep — same convention
 * as lib/process/commitment/candidate.ts). Conformance is checked
 * package-side; when 235 ships the package, `toWorkflowDefinition()`
 * is the single seam that swaps the mirror for the real contract —
 * call sites stay untouched.
 *
 * Kernel purity (AC): no hono / prisma / chain imports — enforced by
 * tests/process-runtime/types.test.ts source scan.
 */
import { z } from "zod";

// ---------- regexes — verbatim from process-contracts/src/v1 ----------

const NAMESPACE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const REFERENCE_TYPE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const WORKFLOW_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const STEP_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const STEP_TYPE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const POLICY_HASH_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const HEX64_RE = /^0x[0-9a-fA-F]{64}$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

const URI_PROTOCOLS = new Set(["http:", "https:", "ipfs:", "ar:"]);
const contractUri = (max: number) =>
  z
    .url()
    .max(max)
    .refine(
      (u) => {
        try {
          const p = new URL(u);
          if (!URI_PROTOCOLS.has(p.protocol)) return false;
          if (p.username || p.password) return false;
          return !(
            (p.protocol === "ipfs:" || p.protocol === "ar:") &&
            (p.host + p.pathname).replace(/\//g, "") === ""
          );
        } catch {
          return false;
        }
      },
      {
        message:
          "uri scheme must be http(s), ipfs, or ar — no credentials, non-empty resource",
      },
    );

// ---------- contract-mirror shapes (process/1) ----------

/** ExternalReference — the only identity form inside contracts (D-235-4). */
export const ExternalReferenceSchema = z
  .object({
    namespace: z.string().min(3).max(255).regex(NAMESPACE_RE),
    referenceType: z.string().min(1).max(64).regex(REFERENCE_TYPE_RE),
    value: z.string().min(1).max(512),
  })
  .strict();
export type ExternalReference = z.infer<typeof ExternalReferenceSchema>;

const externalReferenceKey = (r: ExternalReference) =>
  `${r.namespace}#${r.referenceType}#${r.value}`;

/** Closed enum (D-235-21): adding a type = new schema version. */
export const ACTOR_TYPES = [
  "HUMAN",
  "ORGANIZATION",
  "AI_AGENT",
  "DEVICE",
  "SERVICE",
  "SYSTEM",
] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

/** Public actor identity — no UUID; ≥1 external reference (D-235-21). */
export const ActorRefSchema = z
  .object({
    type: z.enum(ACTOR_TYPES),
    externalReferences: z.array(ExternalReferenceSchema).min(1).max(64),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.externalReferences.forEach((r, i) => {
      const k = externalReferenceKey(r);
      if (seen.has(k)) {
        ctx.addIssue({
          code: "custom",
          path: ["externalReferences", i],
          message:
            "duplicate external reference (namespace+referenceType+value)",
        });
      }
      seen.add(k);
    });
  });
export type ActorRef = z.infer<typeof ActorRefSchema>;

/** PolicyRef {policyId?, version, uri, hash} — hash REQUIRED (D-235-19). */
export const PolicyRefSchema = z
  .object({
    policyId: z.string().min(1).max(128).optional(),
    version: z.string().min(1).max(32),
    uri: contractUri(512),
    hash: z.string().regex(POLICY_HASH_RE),
  })
  .strict();
export type PolicyRef = z.infer<typeof PolicyRefSchema>;

/** Legacy econ-events issuer {address, type, label} (SLICE-213 compat). */
export const EvidenceIssuerCompatSchema = z
  .object({
    address: z.string().regex(EVM_ADDRESS_RE),
    type: z.string().min(1).max(32),
    label: z.string().max(256).optional(),
  })
  .strict();
export type EvidenceIssuerCompat = z.infer<typeof EvidenceIssuerCompatSchema>;

/** EvidenceRef — a LINK, not a fact (D-213-4/D-235-15). */
export const EvidenceRefSchema = z
  .object({
    type: z.string().min(1).max(32),
    hash: z.string().regex(HEX64_RE),
    issuer: z.union([ActorRefSchema, EvidenceIssuerCompatSchema]),
    uri: contractUri(2048).optional(),
  })
  .strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

/**
 * ProcessStep — DAG node; ordering comes from dependsOn edges only,
 * never array order (D-235-25). stepType is an extensible namespaced
 * string, not an enum.
 */
export const ProcessStepSchema = z
  .object({
    stepId: z.string().min(1).max(64).regex(STEP_ID_RE),
    stepType: z.string().min(3).max(128).regex(STEP_TYPE_RE),
    dependsOn: z
      .array(z.string().min(1).max(64).regex(STEP_ID_RE))
      .max(64)
      .default([]),
    policyRefs: z.array(PolicyRefSchema).max(16).default([]),
  })
  .strict();
export type ProcessStep = z.infer<typeof ProcessStepSchema>;

/**
 * RuntimeProcessStep — kernel-local extension of the contract step
 * (245-9 audit M-3/H-1): `config` pins step parameters at definition
 * time (hop scope, wait deadline, notify channel) so they are NOT
 * caller-controlled payload. Runtime-only: the contract document
 * schema does not carry it, and toWorkflowDefinition() strips it.
 */
export const RuntimeProcessStepSchema = ProcessStepSchema.extend({
  config: z.record(z.string(), z.unknown()).optional(),
});
export type RuntimeProcessStep = z.infer<typeof RuntimeProcessStepSchema>;

// ---------- runtime-local workflow definition + seam ----------

export const RUNTIME_WORKFLOW_DEFINITION_SCHEMA_ID = "workflow-definition/1";

/**
 * Runtime-local workflow definition (D-245-Q1): the contract fields
 * WITHOUT the `schema` literal — registry objects are defined in code
 * and the schema id is stamped by the seam, not by authors.
 */
export const RuntimeWorkflowDefinitionSchema = z
  .object({
    workflowId: z.string().min(1).max(128).regex(WORKFLOW_ID_RE),
    version: z.string().min(5).max(64).regex(SEMVER_RE),
    domain: z.string().min(1).max(64).regex(DOMAIN_RE),
    steps: z.array(RuntimeProcessStepSchema).min(1).max(256),
  })
  .strict();
export type RuntimeWorkflowDefinition = z.infer<
  typeof RuntimeWorkflowDefinitionSchema
>;

/** The process/1 document shape — mirror of WorkflowDefinitionSchema. */
export const WorkflowDefinitionDocumentSchema = z
  .object({
    schema: z.literal(RUNTIME_WORKFLOW_DEFINITION_SCHEMA_ID),
    workflowId: z.string().min(1).max(128).regex(WORKFLOW_ID_RE),
    version: z.string().min(5).max(64).regex(SEMVER_RE),
    domain: z.string().min(1).max(64).regex(DOMAIN_RE),
    steps: z.array(ProcessStepSchema).min(1).max(256),
  })
  .strict();
export type WorkflowDefinition = z.infer<
  typeof WorkflowDefinitionDocumentSchema
>;

export interface WorkflowRejection {
  code: "WORKFLOW_INVALID_SCHEMA";
  message: string;
}
export type ToWorkflowDefinitionResult =
  | { ok: true; definition: WorkflowDefinition }
  | { ok: false; rejection: WorkflowRejection };

/**
 * Conversion seam (D-245-Q1): local runtime definition → process/1
 * document. Today it stamps `schema` and re-validates through the
 * mirror; when @agentbadge/process-contracts ships, this function
 * swaps the mirror for the package schema — the only line that moves.
 */
export const toWorkflowDefinition = (
  def: RuntimeWorkflowDefinition,
): ToWorkflowDefinitionResult => {
  // `config` is runtime-local metadata — the contract document does
  // not carry it; strip before stamping (245-9).
  const parsed = WorkflowDefinitionDocumentSchema.safeParse({
    schema: RUNTIME_WORKFLOW_DEFINITION_SCHEMA_ID,
    ...def,
    steps: def.steps.map(({ config: _c, ...s }) => s),
  });
  if (!parsed.success) {
    const msg = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ")
      .slice(0, 200);
    return {
      ok: false,
      rejection: { code: "WORKFLOW_INVALID_SCHEMA", message: msg },
    };
  }
  return { ok: true, definition: parsed.data };
};
