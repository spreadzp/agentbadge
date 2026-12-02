/**
 * SLICE-246-1 (EPIC-246, D-246-Q1/Q10): policy-engine local contract
 * types. Deliberately standalone from process-runtime code: runtime
 * commands/actors are structurally compatible snapshots, while the
 * runtime adapter lands only in SLICE-246-7.
 *
 * Kernel purity: no hono / prisma / chain imports.
 */
import { z } from "zod";

// ---------- actor + command snapshots ----------

export const POLICY_ACTOR_TYPES = [
  "HUMAN",
  "ORGANIZATION",
  "AI_AGENT",
  "DEVICE",
  "SERVICE",
  "SYSTEM",
] as const;

export const PolicyExternalReferenceSchema = z
  .object({
    namespace: z.string().min(3).max(255),
    referenceType: z.string().min(1).max(64),
    value: z.string().min(1).max(512),
  })
  .strict();
export type PolicyExternalReference = z.infer<typeof PolicyExternalReferenceSchema>;

/** Public actor identity mirror — no UUID, external references only. */
export const ActorRefSchema = z
  .object({
    type: z.enum(POLICY_ACTOR_TYPES),
    externalReferences: z.array(PolicyExternalReferenceSchema).min(1).max(64),
  })
  .strict();
export type ActorRef = z.infer<typeof ActorRefSchema>;

/**
 * Command snapshot consumed by policies. The policy engine does not own
 * command kind validation; the runtime boundary already did that.
 */
export const ExecutionCommandSchema = z
  .object({
    commandId: z.string().min(1).max(256),
    processInstanceId: z.string().min(1).max(128),
    stepId: z.string().min(1).max(64),
    kind: z.string().min(1).max(64),
    payload: z.record(z.string(), z.unknown()),
    actorRef: ActorRefSchema,
    issuedAt: z.string().min(1).max(64),
  })
  .strict();
export type ExecutionCommand = z.infer<typeof ExecutionCommandSchema>;

/**
 * Policy reference snapshot mirrored from process/1. The engine needs only
 * policyId+version for the code registry; uri/hash remain part of the
 * step-authored evidence reference and are carried verbatim for audit ctx.
 */
export const PolicyRefSchema = z
  .object({
    policyId: z.string().min(1).max(128).optional(),
    version: z.string().min(1).max(32),
    uri: z.string().min(1).max(512),
    hash: z.string().min(1).max(128),
  })
  .strict();
export type PolicyRef = z.infer<typeof PolicyRefSchema>;

// ---------- preload snapshot shapes ----------

export const PolicyStepStateSchema = z
  .object({
    status: z.string().min(1).max(64),
    facts: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type PolicyStepState = z.infer<typeof PolicyStepStateSchema>;

/** Generic delegation scope axes (D-246-Q5); all are optional filters. */
export const DelegationScopeSchema = z
  .object({
    processInstanceId: z.string().min(1).max(128).optional(),
    domain: z.string().min(1).max(64).optional(),
    action: z.string().min(1).max(64).optional(),
    stepId: z.string().min(1).max(64).optional(),
  })
  .strict();
export type DelegationScope = z.infer<typeof DelegationScopeSchema>;

/** Generic Delegation entity shape (D-246-Q5); store/walk land in 246-3. */
export const DelegationSchema = z
  .object({
    delegationId: z.string().min(1).max(128),
    delegator: ActorRefSchema,
    delegate: ActorRefSchema,
    scope: DelegationScopeSchema,
    expiresAt: z.string().min(1).max(64).optional(),
    revokedAt: z.string().min(1).max(64).optional(),
    mayRedelegate: z.boolean(),
    issuedByDelegationId: z.string().min(1).max(128).optional(),
    createdAt: z.string().min(1).max(64),
  })
  .strict();
export type Delegation = z.infer<typeof DelegationSchema>;

/** A delegation link after bounded resolution; chain walking lands in 246-3. */
export const ResolvedDelegationSchema = z
  .object({
    delegation: DelegationSchema,
    chainDepth: z.number().int().nonnegative(),
  })
  .strict();
export type ResolvedDelegation = z.infer<typeof ResolvedDelegationSchema>;

/** Pure-core spend verdict shape to be produced by checkSpend in 246-5. */
export const SpendCheckResultSchema = z.union([
  z.object({ kind: z.literal("allow") }).strict(),
  z
    .object({
      kind: z.literal("deny"),
      cap: z.string().min(1).max(64).optional(),
      reason: z.string().min(1).max(200),
    })
    .strict(),
  z
    .object({
      kind: z.literal("approvalRequired"),
      reason: z.string().min(1).max(200).optional(),
    })
    .strict(),
]);
export type SpendCheckResult = z.infer<typeof SpendCheckResultSchema>;

/** Consent seam verdict; the 249 implementation replaces the explicit stub. */
export const ConsentResultSchema = z
  .object({
    kind: z.enum(["ALLOW", "DENY"]),
    reasonCode: z.string().min(1).max(128).optional(),
    message: z.string().min(1).max(500).optional(),
  })
  .strict();
export type ConsentResult = z.infer<typeof ConsentResultSchema>;

/** Escrow state is an opaque domain snapshot for policy reads. */
export const EscrowStateSchema = z.record(z.string(), z.unknown());
export type EscrowState = z.infer<typeof EscrowStateSchema>;

// ---------- decision contract (frozen in D-246) ----------

export const PolicyReasonSchema = z
  .object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(500),
    policyId: z.string().min(1).max(128),
    policyVersion: z.string().min(1).max(32),
  })
  .strict();
export type PolicyReason = z.infer<typeof PolicyReasonSchema>;

export const ObligationSchema = z
  .object({
    code: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type Obligation = z.infer<typeof ObligationSchema>;

export const PolicyDecisionSchema = z.union([
  z
    .object({
      kind: z.literal("ALLOW"),
      reasons: z.array(PolicyReasonSchema).min(1),
      obligations: z.array(ObligationSchema),
    })
    .strict(),
  z
    .object({
      kind: z.literal("DENY"),
      reasons: z.array(PolicyReasonSchema).min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("REQUIRE_APPROVAL"),
      reasons: z.array(PolicyReasonSchema).min(1),
      approver: ActorRefSchema,
    })
    .strict(),
]);
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

// ---------- policy-authored partial decisions ----------

/**
 * Policy authors do not stamp their own identity. The engine adds
 * policyId/policyVersion after evaluation so audit identity cannot be forged
 * or accidentally drift from the registered version.
 */
export const PolicyReasonInputSchema = z
  .object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(500),
  })
  .strict();
export type PolicyReasonInput = z.infer<typeof PolicyReasonInputSchema>;

export const PartialDecisionSchema = z.union([
  z
    .object({
      kind: z.literal("ALLOW"),
      reasons: z.array(PolicyReasonInputSchema).min(1),
      obligations: z.array(ObligationSchema),
    })
    .strict(),
  z
    .object({
      kind: z.literal("DENY"),
      reasons: z.array(PolicyReasonInputSchema).min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("REQUIRE_APPROVAL"),
      reasons: z.array(PolicyReasonInputSchema).min(1),
      approver: ActorRefSchema,
    })
    .strict(),
]);
export type PartialDecision = z.infer<typeof PartialDecisionSchema>;

// ---------- evaluation context ----------

/**
 * PolicyEvalCtx — complete preload context for pure sync policies
 * (D-246-Q10). Null means the assembler proved the slot absent/irrelevant;
 * policies must never perform IO to fill it themselves.
 */
export const PolicyEvalCtxSchema = z
  .object({
    actor: ActorRefSchema,
    command: ExecutionCommandSchema,
    stepId: z.string().min(1).max(64),
    stepState: PolicyStepStateSchema.nullable(),
    resolvedDelegations: z.array(ResolvedDelegationSchema).max(256),
    spendCheck: SpendCheckResultSchema.nullable(),
    consentResult: ConsentResultSchema,
    escrowState: EscrowStateSchema.nullable(),
    /** Optional additive contract approved in 246-2: step policy refs to resolve. */
    policyRefs: z.array(PolicyRefSchema).max(16).optional(),
  })
  .strict();
export type PolicyEvalCtx = z.infer<typeof PolicyEvalCtxSchema>;
