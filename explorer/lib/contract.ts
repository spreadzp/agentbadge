/**
 * EPIC-268 / SLICE-268-01 — consumer-side mirror of the Explorer API
 * wire contract (server: src/server/lib/explorer/{contract,spatial,
 * view}.ts, EPIC-267). Hand-synced on purpose — same discipline as
 * agentbadge-demo (O2 "minimal consumer"): a parse failure here means
 * contract drift and must surface as an honest error state, never a
 * silent partial render. No local domain models — these are wire
 * schemas only; shell adds no business state (G31).
 */
import { z } from "zod";

// ─── primitives (inlined from @agentbadge/econ-events primitives.ts —
//  keep byte-identical regexes so validation matches the server) ────
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const DECIMAL_USDC = /^\d{1,12}(\.\d{1,6})?$/;

// ─── axes ──────────────────────────────────────────────────────────
export const EXPLORER_SCHEMA_VERSION = "explorer.v1" as const;
export const EXPLORER_REALITIES = ["PHYSICAL", "VIRTUAL", "DIGITAL"] as const;
export const EXPLORER_ENVIRONMENTS = ["LOCAL", "TESTNET", "MAINNET"] as const;
export const EXPLORER_OPERATING_MODES = ["SIMULATION", "SHADOW", "LIVE"] as const;
export const EXPLORER_VIEW_MODES = ["LIVE", "RECORDED"] as const;
export const EXPLORER_SOURCE_TYPES = ["shipment", "process-demo-task"] as const;
export type ExplorerSourceType = (typeof EXPLORER_SOURCE_TYPES)[number];

export const ExplorerRealitySchema = z.enum(EXPLORER_REALITIES);
export const ExplorerEnvironmentSchema = z.enum(EXPLORER_ENVIRONMENTS);
export const ExplorerOperatingModeSchema = z.enum(EXPLORER_OPERATING_MODES);
export const ExplorerViewModeSchema = z.enum(EXPLORER_VIEW_MODES);
export const ExplorerDomainSchema = z
  .enum(["SUPPLY_CHAIN", "DIGITAL_SERVICE", "OTHER"])
  .or(z.string().min(1).max(32));

export type ExplorerReality = z.infer<typeof ExplorerRealitySchema>;
export type ExplorerEnvironment = z.infer<typeof ExplorerEnvironmentSchema>;
export type ExplorerOperatingMode = z.infer<
  typeof ExplorerOperatingModeSchema
>;
export type ExplorerViewMode = z.infer<typeof ExplorerViewModeSchema>;

// ─── spatial ───────────────────────────────────────────────────────
export const ExplorerPositionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("slot"), slotId: z.string().min(1).max(64) }),
  z.object({
    kind: z.literal("geo"),
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
]);
export type ExplorerPosition = z.infer<typeof ExplorerPositionSchema>;

export const CoordinateSpaceSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(["SCHEMATIC", "GEO"]),
  crs: z.string().min(1).max(64).optional(),
});
export type CoordinateSpace = z.infer<typeof CoordinateSpaceSchema>;

export const ContentInterpretationSchema = z.enum([
  "REAL_GEOGRAPHY",
  "FICTIONAL_OVERLAY",
  "ABSTRACT",
]);
export type ContentInterpretation = z.infer<
  typeof ContentInterpretationSchema
>;

// ─── sourceRef / trust ─────────────────────────────────────────────
export const SourceRefSchema = z.object({
  type: z.string().min(1).max(64),
  id: z.string().min(1).max(256),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

export const TrustMetadataSchema = z.object({
  reality: ExplorerRealitySchema,
  environment: ExplorerEnvironmentSchema,
  operatingMode: ExplorerOperatingModeSchema,
  sourceRef: SourceRefSchema,
  provenanceStatus: z.enum(["ASSERTED", "MIXED", "SOURCE_VERIFIED"]),
  verificationStatus: z.enum([
    "NONE",
    "ADVISORY_ONLY",
    "PENDING",
    "ACCEPTED",
    "REJECTED",
    "MIXED",
  ]),
  verificationDetail: z.string().min(1).max(256).optional(),
});
export type TrustMetadata = z.infer<typeof TrustMetadataSchema>;

// ─── participants / evidence / economics ───────────────────────────
export const ExplorerParticipantSchema = z.object({
  slot: z.string().min(1).max(64),
  address: z.string().regex(ADDRESS).optional(),
  agentId: z.string().min(1).max(128).optional(),
  type: z.string().min(1).max(32).optional(),
  label: z.string().min(1).max(256).optional(),
});
export type ExplorerParticipant = z.infer<typeof ExplorerParticipantSchema>;

export const ExplorerEvidenceRefSchema = z.object({
  type: z.string().min(1).max(64),
  hash: z.string().min(1).max(1024),
  issuedAt: z.string().regex(ISO_TS).optional(),
  issuer: z
    .object({
      type: z.string().min(1).max(32).optional(),
      label: z.string().min(1).max(256).optional(),
    })
    .optional(),
  verdict: z.string().min(1).max(64).optional(),
  issuerIsParty: z.boolean().optional(),
  issuerIsCounterparty: z.boolean().optional(),
  synthetic: z.boolean().optional(),
  /** https only at the contract level — a non-https verifyUrl is
   *  contract drift and surfaces as such, not a withheld link
   *  (268-08 audit; the render sink stays https-gated too). */
  verifyUrl: z
    .string()
    .max(1024)
    .refine((u) => u.startsWith("https://"), {
      message: "verifyUrl must be an https URL",
    })
    .optional(),
});
export type ExplorerEvidenceRef = z.infer<typeof ExplorerEvidenceRefSchema>;

export const ExplorerObligationSchema = z.object({
  id: z.string().min(1).max(160),
  role: z.string().min(1).max(64).optional(),
  amount: z.string().regex(DECIMAL_USDC),
  currency: z.string().min(1).max(16),
  status: z.string().min(1).max(64),
  condition: z.string().min(1).max(64).optional(),
  txRefs: z
    .record(z.string().min(1).max(32), z.string().regex(HEX32))
    .optional(),
});
export type ExplorerObligation = z.infer<typeof ExplorerObligationSchema>;

export const ExplorerEconomicsSchema = z.object({
  obligations: z.array(ExplorerObligationSchema).max(256),
  outstanding: z.string().regex(DECIMAL_USDC).optional(),
  settled: z.string().regex(DECIMAL_USDC).optional(),
  metrics: z.record(z.string().min(1).max(64), z.unknown()).optional(),
});
export type ExplorerEconomics = z.infer<typeof ExplorerEconomicsSchema>;

// ─── timeline / steps / process ────────────────────────────────────
export const ExplorerTimelineEntrySchema = z.object({
  ordinal: z.number().int().nonnegative(),
  kind: z.string().min(1).max(64),
  ts: z.string().regex(ISO_TS),
  stepRef: z.string().min(1).max(160).optional(),
  producer: z.string().min(1).max(32).optional(),
  reality: ExplorerRealitySchema.optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type ExplorerTimelineEntry = z.infer<
  typeof ExplorerTimelineEntrySchema
>;

export const ExplorerStepSchema = z.object({
  stepId: z.string().min(1).max(160),
  index: z.number().int().nonnegative(),
  kind: z.string().min(1).max(64),
  status: z.string().min(1).max(64),
  label: z.string().min(1).max(256).optional(),
  sourceRef: SourceRefSchema.optional(),
  position: ExplorerPositionSchema.optional(),
  reality: ExplorerRealitySchema.optional(),
  participants: z.array(ExplorerParticipantSchema).max(32).optional(),
  evidence: z.array(ExplorerEvidenceRefSchema).max(64).optional(),
  provenance: z
    .object({
      assertedBy: z.string().min(1).max(128).optional(),
      rolesAssertedBy: z.string().regex(ADDRESS).optional(),
      evidenceAssertedBy: z.string().regex(ADDRESS).optional(),
    })
    .optional(),
  advisoryFlags: z.array(z.string().min(1).max(64)).max(32).optional(),
});
export type ExplorerStep = z.infer<typeof ExplorerStepSchema>;

export const ExplorerProcessSchema = z
  .object({
    processId: z.string().min(1).max(256),
    sourceRef: SourceRefSchema,
    reality: ExplorerRealitySchema,
    environment: ExplorerEnvironmentSchema,
    operatingMode: ExplorerOperatingModeSchema,
    domain: ExplorerDomainSchema.optional(),
    status: z.string().min(1).max(64),
    trust: TrustMetadataSchema,
  })
  .superRefine((p, ctx) => {
    // Two copies of the same trust axes must AGREE (268-08 audit
    // M-8): a payload whose top-level and trust.* axes disagree is
    // contract drift, surfaced as a parse failure — never rendered
    // as "banner says SIMULATION, header says LIVE".
    for (const axis of ["reality", "environment", "operatingMode"] as const) {
      if (p[axis] !== p.trust[axis]) {
        ctx.addIssue({
          code: "custom",
          path: [axis],
          message: `top-level ${axis} disagrees with trust.${axis} — contradictory trust axes`,
        });
      }
    }
  });
export type ExplorerProcess = z.infer<typeof ExplorerProcessSchema>;

export const ExplorerProcessDetailSchema = ExplorerProcessSchema.extend({
  timeline: z.array(ExplorerTimelineEntrySchema).max(4096),
  steps: z.array(ExplorerStepSchema).max(256),
  economics: ExplorerEconomicsSchema.optional(),
  evidence: z.array(ExplorerEvidenceRefSchema).max(128).optional(),
  advisoryFlags: z.array(z.string().min(1).max(64)).max(32).optional(),
  limits: z.array(z.string().min(1).max(256)).min(1),
}).superRefine((p, ctx) => {
  // Identity fields must be unique — duplicate stepIds collide as
  // React keys and node ids; duplicate ordinals collide as timeline
  // keys (268-08 audit). Drift surfaces at parse, not at render.
  const stepIds = new Set<string>();
  for (const [i, s] of p.steps.entries()) {
    if (stepIds.has(s.stepId)) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "stepId"],
        message: `duplicate stepId "${s.stepId}"`,
      });
    }
    stepIds.add(s.stepId);
  }
  const ordinals = new Set<number>();
  for (const [i, t] of p.timeline.entries()) {
    if (ordinals.has(t.ordinal)) {
      ctx.addIssue({
        code: "custom",
        path: ["timeline", i, "ordinal"],
        message: `duplicate timeline ordinal ${t.ordinal}`,
      });
    }
    ordinals.add(t.ordinal);
  }
});
export type ExplorerProcessDetail = z.infer<
  typeof ExplorerProcessDetailSchema
>;

// ─── worlds / maps / view context ──────────────────────────────────
export const WorldViewSchema = z.object({
  worldViewId: z.string().min(1).max(64),
  label: z.string().min(1).max(128),
  mode: ExplorerViewModeSchema,
  supportedReality: z.array(ExplorerRealitySchema).min(1),
  mapIds: z.array(z.string().min(1).max(64)),
  description: z.string().min(1).max(512).optional(),
});
export type WorldView = z.infer<typeof WorldViewSchema>;

export const MapRefSchema = z.object({
  mapId: z.string().min(1).max(64),
  version: z.string().min(1).max(32),
  shellApiVersion: z.string().min(1).max(32),
  schemaVersion: z.string().min(1).max(32),
});
export type MapRef = z.infer<typeof MapRefSchema>;

export const ExplorerMapDescriptorSchema = z.object({
  ref: MapRefSchema,
  coordinateSpace: CoordinateSpaceSchema,
  contentInterpretation: ContentInterpretationSchema,
  servedSourceTypes: z.array(z.enum(EXPLORER_SOURCE_TYPES)).min(1),
});
export type ExplorerMapDescriptor = z.infer<
  typeof ExplorerMapDescriptorSchema
>;

export const ViewContextSchema = z.object({
  viewMode: ExplorerViewModeSchema,
  reality: ExplorerRealitySchema,
  environment: ExplorerEnvironmentSchema,
  operatingMode: ExplorerOperatingModeSchema,
  artifactId: z.string().min(1).max(128).optional(),
});
export type ViewContext = z.infer<typeof ViewContextSchema>;

// ─── snapshot / empty / error envelopes ────────────────────────────
export const EXPLORER_CONSISTENCY = ["CONSISTENT", "DEGRADED"] as const;
export const SnapshotMetaSchema = z.object({
  snapshotVersion: z.string().min(1).max(64),
  generatedAt: z.string().regex(ISO_TS),
  consistency: z.enum(EXPLORER_CONSISTENCY),
  appliedThroughSeq: z
    .string()
    .regex(/^\d+$/)
    .optional(),
});
export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;

export const EXPLORER_EMPTY_STATES = [
  "EMPTY_WORLD",
  "NO_PUBLIC_PROCESSES",
  "NO_REPLAY_AVAILABLE",
] as const;
export const ExplorerEmptyStateSchema = z.enum(EXPLORER_EMPTY_STATES);
export type ExplorerEmptyState = z.infer<typeof ExplorerEmptyStateSchema>;

export const EXPLORER_ERROR_CODES = [
  "INVALID_ID",
  "INVALID_PARAM",
  "NOT_FOUND",
  "PROCESS_HIDDEN",
  "SOURCE_UNAVAILABLE",
  "DATA_UNAVAILABLE",
  "RATE_LIMITED",
  "UNAVAILABLE",
] as const;

export const ExplorerErrorSchema = z.object({
  error: z.object({
    code: z.enum(EXPLORER_ERROR_CODES).or(z.string().min(1).max(64)),
    message: z.string().min(1).max(512),
  }),
});
export type ExplorerError = z.infer<typeof ExplorerErrorSchema>;

/** Envelope: `{...data, snapshot}` — snapshot parsed separately so the
 *  payload schema stays the inner type. */
export type ExplorerEnvelope<T> = {
  data: T;
  snapshot: SnapshotMeta;
  etag: string | null;
};
