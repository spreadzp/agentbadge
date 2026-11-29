/**
 * EPIC-267 / SLICE-267-01 — Explorer domain contract (process side).
 *
 * The single honest contract any future map reads: which processes may
 * be shown and what the platform knows about each (D-266-23/25/26/31).
 * NOT a scene-ready model (map adapters live in 268/270), NOT a ledger
 * copy — a projection contract over canonical replay + curated
 * visibility. Adapters (267-04) transform canonical read-models into
 * these shapes; they never recompute business state (G51).
 *
 * Two canonical sources exist on prod (2026-11-29) and BOTH must map
 * into the same fields — see docs/EPICS/267-explorer-data-contract-api/
 * SOURCE-MAPPING.md:
 *   sourceRef.type "shipment"           → ShipmentReplayResponse
 *   sourceRef.type "process-demo-task"  → GET /api/demo/showcase view
 *
 * Read-schema discipline mirrors @agentbadge/econ-events api.ts:
 * structurally precise on fields we emit (addresses, hex, decimal
 * USDC, ISO ts, closed enums the contract owns), OPEN on `kind`/`type`/
 * `status`/`domain` so a newer producer never bricks an older client.
 * Source-native `status` is verbatim — normalization is the map
 * adapter's job, not the contract's (G51: no reinterpretation).
 *
 * Spatial primitives (Position/CoordinateSpace/interpretation) live
 * in ./spatial.ts; view-layer entities (WorldView/Map/Scene/
 * ViewContext/SnapshotMeta/PublicationEntry/errors) in ./view.ts —
 * same contract, split for the file-size caps.
 */

import { z } from "zod";
import {
  ADDRESS,
  DECIMAL_USDC,
  HEX32,
  ISO_TS,
} from "@agentbadge/econ-events";
import { ExplorerPositionSchema } from "./spatial";

/** Contract version — MapRef.schemaVersion pins this. */
export const EXPLORER_SCHEMA_VERSION = "explorer.v1" as const;

// ─── Axes (D-266-1) — closed enums; the contract owns the semantics ──

export const EXPLORER_REALITIES = ["PHYSICAL", "VIRTUAL", "DIGITAL"] as const;
export const EXPLORER_ENVIRONMENTS = ["LOCAL", "TESTNET", "MAINNET"] as const;
export const EXPLORER_OPERATING_MODES = ["SIMULATION", "SHADOW", "LIVE"] as const;
/** D-266-42 (r7): reserved fourth axis — optional, lenient read. */
export const EXPLORER_DOMAINS = ["SUPPLY_CHAIN", "DIGITAL_SERVICE", "OTHER"] as const;
export const EXPLORER_VIEW_MODES = ["LIVE", "RECORDED"] as const;

export const ExplorerRealitySchema = z.enum(EXPLORER_REALITIES);
export const ExplorerEnvironmentSchema = z.enum(EXPLORER_ENVIRONMENTS);
export const ExplorerOperatingModeSchema = z.enum(EXPLORER_OPERATING_MODES);
/** Lenient read (D-266-42): known values pass typed, unknown domain
 *  values parse as opaque strings — forward-compat, v1 never filters. */
export const ExplorerDomainSchema = z
  .enum(EXPLORER_DOMAINS)
  .or(z.string().min(1).max(32));
export const ExplorerViewModeSchema = z.enum(EXPLORER_VIEW_MODES);

export type ExplorerReality = z.infer<typeof ExplorerRealitySchema>;
export type ExplorerEnvironment = z.infer<typeof ExplorerEnvironmentSchema>;
export type ExplorerOperatingMode = z.infer<typeof ExplorerOperatingModeSchema>;
export type ExplorerViewMode = z.infer<typeof ExplorerViewModeSchema>;

// ─── SourceRef — canonical identity of a projected object ───────────

/** Closed set for adapter dispatch and the publication registry
 *  (267-02). `sourceRef.type` on the wire stays OPEN (lenient read):
 *  a new source type must parse, not break old clients. */
export const EXPLORER_SOURCE_TYPES = ["shipment", "process-demo-task"] as const;
export type ExplorerSourceType = (typeof EXPLORER_SOURCE_TYPES)[number];

export const SourceRefSchema = z.object({
  /** OPEN on read — see EXPLORER_SOURCE_TYPES for the v1 dispatch set. */
  type: z.string().min(1).max(64),
  /** Canonical id inside the source (shipmentId, taskId, event id…). */
  id: z.string().min(1).max(256),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

// ─── TrustMetadata (D-266-26) — object-scope, typed, never a banner ──

/** How far the projected claims trace to a verified source. ASSERTED =
 *  self-declared (roles/evidence by *AssertedBy actors); SOURCE_VERIFIED
 *  = source binding confirmed; MIXED = both present. Synthetic-asserted
 *  provenance can never claim SOURCE_VERIFIED for physical facts
 *  (G64/G65, D-266-33). */
export const EXPLORER_PROVENANCE_STATUSES = [
  "ASSERTED",
  "MIXED",
  "SOURCE_VERIFIED",
] as const;

/** Verdict axis, object-scope. NONE = verification not applicable;
 *  ADVISORY_ONLY = checked-advisory, never a verdict (shipment evidence
 *  per REPLAY_LIMITS); PENDING/ACCEPTED/REJECTED = verdict states;
 *  MIXED = differing verdicts across the object's children. */
export const EXPLORER_VERIFICATION_STATUSES = [
  "NONE",
  "ADVISORY_ONLY",
  "PENDING",
  "ACCEPTED",
  "REJECTED",
  "MIXED",
] as const;

export const TrustMetadataSchema = z.object({
  reality: ExplorerRealitySchema,
  environment: ExplorerEnvironmentSchema,
  operatingMode: ExplorerOperatingModeSchema,
  sourceRef: SourceRefSchema,
  provenanceStatus: z.enum(EXPLORER_PROVENANCE_STATUSES),
  verificationStatus: z.enum(EXPLORER_VERIFICATION_STATUSES),
  /** Verbatim detail from the source (e.g. demo decision ACCEPTED/HOLD
   *  + reasonCodes) — typed status above is the render key, this is
   *  the raw claim. Optional; never fabricated. */
  verificationDetail: z.string().min(1).max(256).optional(),
});
export type TrustMetadata = z.infer<typeof TrustMetadataSchema>;

// ─── Participants / evidence / economics (whitelist shapes) ─────────

/** A projected participant — curated role slot + optional address.
 *  Addresses may appear in technical details but are NEVER linked to a
 *  person/company (D-266-10); `label` is a curated display hint, not
 *  verified legal identity (D-266-12). */
export const ExplorerParticipantSchema = z.object({
  /** Role slot — OPEN vocab (custodian|receiver|coder|reviewer|…). */
  slot: z.string().min(1).max(64),
  address: z.string().regex(ADDRESS).optional(),
  agentId: z.string().min(1).max(128).optional(),
  /** Participant kind (org|agent|device|…) — OPEN on read. */
  type: z.string().min(1).max(32).optional(),
  label: z.string().min(1).max(256).optional(),
});
export type ExplorerParticipant = z.infer<typeof ExplorerParticipantSchema>;

/** Evidence metadata — whitelist BY CONSTRUCTION: type + hash +
 *  verdict + timestamp + safe issuer + public-verification link only
 *  (D-266-11). The raw `uri`/content is private (D-266-10) and has no
 *  field here — absence is the whitelist, not a nulled column. */
export const ExplorerEvidenceRefSchema = z.object({
  /** Evidence type — OPEN on read (unknown future types = opaque). */
  type: z.string().min(1).max(64),
  /** Hash/digest/signature — format is source-native (hex32 for
   *  shipments, sha/EIP-712 for demo) — open string, not normalized. */
  hash: z.string().min(1).max(1024),
  issuedAt: z.string().regex(ISO_TS).optional(),
  issuer: z
    .object({
      type: z.string().min(1).max(32).optional(),
      label: z.string().min(1).max(256).optional(),
    })
    .optional(),
  verdict: z.string().min(1).max(64).optional(),
  /** Provenance annotations (issuerIsHopParty/issuerIsCounterparty
   *  lifted verbatim) — provenance facts, never endorsements. */
  issuerIsParty: z.boolean().optional(),
  issuerIsCounterparty: z.boolean().optional(),
  /** D-266-11/33: synthetic evidence is ALWAYS marked — UI renders
   *  "SYNTHETIC/TEST DATA"; absent/false = not marked synthetic. */
  synthetic: z.boolean().optional(),
  /** Public-verification link (tx/attestation page) — NOT the private
   *  evidence content URI. */
  verifyUrl: z.string().max(1024).optional(),
});
export type ExplorerEvidenceRef = z.infer<typeof ExplorerEvidenceRefSchema>;

/** One payable obligation — public economics per D-266-12: amount,
 *  status, public tx refs. Status is source-native verbatim
 *  (CONFIRMED/INCONSISTENT for demo; paid/… for shipment hops). */
export const ExplorerObligationSchema = z.object({
  id: z.string().min(1).max(160),
  role: z.string().min(1).max(64).optional(),
  amount: z.string().regex(DECIMAL_USDC),
  currency: z.string().min(1).max(16),
  status: z.string().min(1).max(64),
  condition: z.string().min(1).max(64).optional(),
  /** Label → chain tx hash (deposit|release|reclaim|settle|…). */
  txRefs: z
    .record(z.string().min(1).max(32), z.string().regex(HEX32))
    .optional(),
});
export type ExplorerObligation = z.infer<typeof ExplorerObligationSchema>;

export const ExplorerEconomicsSchema = z.object({
  obligations: z.array(ExplorerObligationSchema).max(256),
  outstanding: z.string().regex(DECIMAL_USDC).optional(),
  settled: z.string().regex(DECIMAL_USDC).optional(),
  /** Verbatim source economics (escrowed/refunded/actualPaid/tokens/
   *  completedPct/…) — tokens are resources, NEVER merged into money
   *  (G35/G36 of EPIC-260). Adapter copies, does not compute (G51). */
  metrics: z.record(z.string().min(1).max(64), z.unknown()).optional(),
});
export type ExplorerEconomics = z.infer<typeof ExplorerEconomicsSchema>;

// ─── Timeline / steps ────────────────────────────────────────────────

export const ExplorerTimelineEntrySchema = z.object({
  /** Canonical order key — shipment seq or source array index. */
  ordinal: z.number().int().nonnegative(),
  /** Event kind — OPEN on read (unknown kinds = opaque). */
  kind: z.string().min(1).max(64),
  ts: z.string().regex(ISO_TS),
  /** Canonical step ref this event belongs to ("hop:0",
   *  "execution:<id>:iter:<n>") when the source names one. */
  stepRef: z.string().min(1).max(160).optional(),
  /** Neutral producer vocab (operator|agent|github|chain|system|…)
   *  — never an operator principal name. */
  producer: z.string().min(1).max(32).optional(),
  /** Per-step reality override for hybrid chains (D-266-42, r6) —
   *  absent → inherits process-level reality. SIMULATION ≠ VIRTUAL:
   *  different axes (operatingMode lives above). */
  reality: ExplorerRealitySchema.optional(),
  /** Whitelisted detail payload — API layer decides fields (267-03). */
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type ExplorerTimelineEntry = z.infer<typeof ExplorerTimelineEntrySchema>;

/** Unified process step — covers shipment hop, demo execution and demo
 *  obligation. `stepId` is a canonical ref string ("hop:0",
 *  "execution:<id>", "obligation:<role>") — never a new domain id. */
export const ExplorerStepSchema = z.object({
  stepId: z.string().min(1).max(160),
  index: z.number().int().nonnegative(),
  /** OPEN step kind (hop|execution|obligation|…). */
  kind: z.string().min(1).max(64),
  /** Source-native step status verbatim. */
  status: z.string().min(1).max(64),
  label: z.string().min(1).max(256).optional(),
  sourceRef: SourceRefSchema.optional(),
  /** Display coordinate — filled by the map adapter from curated
   *  scene config, never by the source adapter (G35). */
  position: ExplorerPositionSchema.optional(),
  /** Per-step reality override (D-266-42) — inherits process-level. */
  reality: ExplorerRealitySchema.optional(),
  participants: z.array(ExplorerParticipantSchema).max(32).optional(),
  evidence: z.array(ExplorerEvidenceRefSchema).max(64).optional(),
  /** Self-declared-claim provenance — who asserted roles/evidence,
   *  verbatim (*AssertedBy). Asserted ≠ verified identity. */
  provenance: z
    .object({
      assertedBy: z.string().min(1).max(128).optional(),
      rolesAssertedBy: z.string().regex(ADDRESS).optional(),
      evidenceAssertedBy: z.string().regex(ADDRESS).optional(),
    })
    .optional(),
  /** Canonical advisory flags lifted verbatim — names of flags that
   *  are TRUE on the source (tempViolation, missingEvidence, …).
   *  Detection lives in canonical replay; the adapter passes flags
   *  through, never computes them (G75). */
  advisoryFlags: z.array(z.string().min(1).max(64)).max(32).optional(),
});
export type ExplorerStep = z.infer<typeof ExplorerStepSchema>;

// ─── Process entities (D-266-23) ─────────────────────────────────────

/** The process card — identity + axes + verbatim status + object-scope
 *  trust. List endpoints emit this shape. */
export const ExplorerProcessSchema = z.object({
  processId: z.string().min(1).max(256),
  sourceRef: SourceRefSchema,
  reality: ExplorerRealitySchema,
  environment: ExplorerEnvironmentSchema,
  operatingMode: ExplorerOperatingModeSchema,
  /** Optional forward-compat axis (D-266-42) — v1 does not group or
   *  filter by it. */
  domain: ExplorerDomainSchema.optional(),
  /** Source-native status verbatim — OPEN string, never normalized. */
  status: z.string().min(1).max(64),
  trust: TrustMetadataSchema,
});
export type ExplorerProcess = z.infer<typeof ExplorerProcessSchema>;

/** Process detail — card + canonical timeline + steps + economics +
 *  honest limits. `limits` is ALWAYS non-empty (D-215-3 pattern): the
 *  vitrine declares what it does not prove. */
export const ExplorerProcessDetailSchema = ExplorerProcessSchema.extend({
  timeline: z.array(ExplorerTimelineEntrySchema).max(4096),
  steps: z.array(ExplorerStepSchema).max(256),
  economics: ExplorerEconomicsSchema.optional(),
  /** Process-level evidence cards — refs not bindable to a single
   *  step land here (step-bound evidence lives on steps). */
  evidence: z.array(ExplorerEvidenceRefSchema).max(128).optional(),
  /** Process-level union of step advisory flags — verbatim set. */
  advisoryFlags: z.array(z.string().min(1).max(64)).max(32).optional(),
  limits: z.array(z.string().min(1).max(256)).min(1),
});
export type ExplorerProcessDetail = z.infer<typeof ExplorerProcessDetailSchema>;
