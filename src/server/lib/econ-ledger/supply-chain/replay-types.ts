/**
 * SLICE-215-1 (D-215-1): replay-view response contract — schema + types
 * FIRST, so `GET /api/ledger/shipments/:id` (215-2) and honest-empty
 * (215-3) build against a fixed contract, not a shape invented ad hoc.
 *
 *   { shipmentId, client, status, timeline[], hops[], aggregate, limits }
 *
 * Semantics the endpoint must honor:
 *  - timeline: the shipment's own event stream flattened to
 *    {seq, kind, ts, hopIndex?} in seq order — the log is SoT.
 *  - hops: plan + derived state per hop, INCLUDING the advisory flag
 *    set (tempViolation, fakeSensor, missingEvidence, gpsAnomaly,
 *    disputed) and provenance annotations (rolesAssertedBy,
 *    evidenceAssertedBy, issuerIsHopParty, issuerIsCounterparty) — final list per O-215-1.
 *  - limits: honest-limitation strings, ALWAYS present and non-empty
 *    (D-215-3) — the vitrine declares what it does NOT prove.
 *
 * Read/contract schema discipline mirrors @agentbadge/econ-events api.ts:
 * structurally precise on fields we emit ourselves (addresses, hex32,
 * decimal USDC), OPEN on `kind` so a newer event kind never bricks the
 * parse for older clients.
 */

import { z } from "zod";
import {
  ADDRESS,
  DECIMAL_USDC,
  EvidenceRefSchema,
  HEX32,
  ISO_TS,
  ParticipantRolesSchema,
} from "@agentbadge/econ-events";

/** Shipment-level status derived from hop states:
 *  `offered` — plan exists, no hop progressed yet;
 *  `in_progress` — at least one hop handed_off/paid/verified;
 *  `completed` — every hop verified;
 *  `disputed` — at least one hop carries a fail verdict (D-214-4). */
export const SHIPMENT_REPLAY_STATUSES = [
  "offered",
  "in_progress",
  "completed",
  "disputed",
] as const;
export type ShipmentReplayStatus = (typeof SHIPMENT_REPLAY_STATUSES)[number];

/** Per-event row of the readable timeline — a flat projection of the
 *  shipment's canonical event stream. `hopIndex` links the event to a
 *  hop when the payload names one (handoff/pay/verify). */
export const ReplayTimelineEntrySchema = z.object({
  /** Monotonic seq inside (source, sourceId) — canonical order key. */
  seq: z.number().int().positive(),
  /** OPEN on read — a kind added by a newer writer must parse as an
   *  opaque string for older clients (read-side leniency, N-3). */
  kind: z.string().min(1).max(64),
  /** ISO-8601 UTC timestamp of the underlying event. */
  ts: z.string().regex(ISO_TS),
  hopIndex: z.number().int().nonnegative().optional(),
});
export type ReplayTimelineEntry = z.infer<typeof ReplayTimelineEntrySchema>;

/** Evidence ref as surfaced by the replay — the payload ref plus the
 *  projection-time annotation `issuerIsHopParty` (is the self-declared
 *  issuer one of the hop's parties). Mirrors ShipmentEvidenceRefSchema
 *  in @agentbadge/econ-events api.ts, kept local because that schema is
 *  not exported from the package index. */
export const ReplayEvidenceRefSchema = EvidenceRefSchema.extend({
  /** 216-3 (audit H-1): renamed — membership in the hop's party set
   *  is a provenance fact, never an endorsement of the claim. */
  issuerIsHopParty: z.boolean(),
  /** 216-3 (audit H-1): issuer IS the hop's counterparty — the actor
   *  asserts the claim on the receiver's behalf (self-serving channel). */
  issuerIsCounterparty: z.boolean().optional(),
});
export type ReplayEvidenceRef = z.infer<typeof ReplayEvidenceRefSchema>;

/** One hop of the replay: plan terms + derived state + advisory flags.
 *  `roles`/`evidence` are SELF-DECLARED claims by the handoff actor —
 *  provenance fields say who asserted them, never verified identity
 *  (D-212-3, D-213-4). */
export const ReplayHopSchema = z.object({
  index: z.number().int().nonnegative(),
  receiver: z.string().regex(ADDRESS),
  /** Plan pay for this leg, decimal USDC. */
  amountUsdc: z.string().regex(DECIMAL_USDC),
  /** offered → handed_off → paid → verified (derived, never caller input). */
  status: z.enum(["offered", "handed_off", "paid", "verified"]),
  /** ERC-8183 job bound to the hop (0x0/deferred → omitted).
   *  216-3 (audit H-7): bounded — an unbounded id is a payload bomb. */
  jobId: z.string().min(1).max(128).optional(),
  /** Settle transaction hash when the pay leg landed onchain. */
  txHash: z.string().regex(HEX32).optional(),
  roles: ParticipantRolesSchema.optional(),
  /** 216-3 (audit H-7): provenance actors are addresses — bound them. */
  rolesAssertedBy: z.string().regex(ADDRESS).optional(),
  evidence: z.array(ReplayEvidenceRefSchema).optional(),
  evidenceAssertedBy: z.string().regex(ADDRESS).optional(),
  // Advisory flags (applyAdvisoryFlags, final list per O-215-1) —
  // "this data needs policy review", never a verdict.
  tempViolation: z.boolean().optional(),
  fakeSensor: z.boolean().optional(),
  missingEvidence: z.boolean().optional(),
  gpsAnomaly: z.boolean().optional(),
  disputed: z.boolean().optional(),
  /** 216-3 (audit H-1): counterparty-issued evidence seen on the hop. */
  counterpartyIssued: z.boolean().optional(),
});
export type ReplayHop = z.infer<typeof ReplayHopSchema>;

/** Chain-level aggregate — derived, never stored. */
export const ReplayAggregateSchema = z.object({
  /** Share of hops that reached `verified`, 0..100. */
  completedPct: z.number().min(0).max(100),
  /** Current custody holder (last handoff receiver; client pre-first
   *  handoff). Absent when no custody can be derived. */
  currentCustodian: z.string().regex(ADDRESS).optional(),
  /** Plan amount on hops not yet paid, decimal USDC. */
  outstandingUsdc: z.string().regex(DECIMAL_USDC),
});
export type ReplayAggregate = z.infer<typeof ReplayAggregateSchema>;

/** Public external reference — the asset registry's internal row id is
 *  deliberately absent (D-235-20: public lineage is ref-addressed). */
export const ReplayAssetExternalReferenceSchema = z.object({
  namespace: z.string().min(1).max(255),
  referenceType: z.string().min(1).max(64),
  value: z.string().min(1).max(512),
});

/** Public AssetRef projection used by the replay lineage block. */
export const ReplayAssetRefSchema = z.object({
  assetType: z.string().min(1).max(128),
  domain: z.string().min(1).max(64),
  externalReferences: z.array(ReplayAssetExternalReferenceSchema).min(1).max(64),
});
export type ReplayAssetRef = z.infer<typeof ReplayAssetRefSchema>;

/** One public lineage node. Quantities ride the incoming edge; internal
 *  asset UUIDs and operationEventRef payloads are intentionally not exported. */
export interface ReplayLineageNode {
  assetRef: ReplayAssetRef;
  depth: number;
  relationType?: string;
  quantity?: string;
  unit?: string;
  repeated: boolean;
  truncated: boolean;
  children: ReplayLineageNode[];
}

export const ReplayLineageNodeSchema: z.ZodType<ReplayLineageNode> = z.lazy(() =>
  z.object({
    assetRef: ReplayAssetRefSchema,
    depth: z.number().int().nonnegative(),
    relationType: z.string().min(1).max(64).optional(),
    quantity: z.string().min(1).max(64).optional(),
    unit: z.string().min(1).max(64).optional(),
    repeated: z.boolean(),
    truncated: z.boolean(),
    children: z.array(ReplayLineageNodeSchema),
  }),
);

/** Bounded descendant tree attached to a shipment replay when the batch
 *  is present in the asset registry. Absence of the field means no
 *  registered lineage was found — the vitrine never fabricates one. */
export const ReplayLineageSchema = z.object({
  root: ReplayLineageNodeSchema,
  maxDepth: z.number().int().nonnegative(),
  truncated: z.boolean(),
  depthLimitReached: z.boolean(),
});
export type ReplayLineage = z.infer<typeof ReplayLineageSchema>;


/** Public measurement verification states for the replay vitrine. The
 *  happy path means the evidence digest resolved to a measurement artifact
 *  whose canonical bytes rehash to the same digest AND whose ingest row is
 *  accepted; anything less is shown as a limitation state, never upgraded. */
export const REPLAY_MEASUREMENT_VERIFICATION_STATUSES = [
  "verified-artifact-and-accepted-ingest",
  "artifact-read-error",
  "artifact-missing",
  "artifact-invalid",
  "artifact-digest-mismatch",
  "accepted-ingest-missing",
  "asset-ref-mismatch",
] as const;

/** Public measurement row attached to custody evidence. Internal database
 *  ids are deliberately absent; the artifact digest and public endpoint
 *  are the durable references. Optional value/trust fields stay absent on
 *  unreadable/invalid artifacts rather than inventing measurement data. */
export const ReplayMeasurementSchema = z.object({
  artifactDigest: z.string().regex(HEX32),
  artifactUri: z.string().min(1).max(2048),
  hopIndex: z.number().int().nonnegative().optional(),
  property: z.string().min(1).max(32).optional(),
  value: z.string().min(1).max(64).optional(),
  unit: z.string().min(1).max(64).optional(),
  observedAt: z.string().regex(ISO_TS).optional(),
  sequenceNumber: z.number().int().nonnegative().optional(),
  declaredTrustLevel: z.string().min(1).max(64).optional(),
  assessedTrustLevel: z.string().min(1).max(64).optional(),
  verificationStatus: z.enum(REPLAY_MEASUREMENT_VERIFICATION_STATUSES),
  subjectAssetRef: ReplayAssetRefSchema.optional(),
  /** Positive test-data marker only. Absence does NOT mean production/real
   *  data; presence means the row is explicitly synthetic DEVIN-TEST data. */
  testDataMarker: z.literal("DEVIN-TEST").optional(),
});
export type ReplayMeasurement = z.infer<typeof ReplayMeasurementSchema>;

/** Honest-limitation strings shipped in every response (D-215-3). */
export const REPLAY_LIMITS_V1 = [
  "linear hops only",
  "manual settlement per hop",
  "evidence is advisory — not verified",
  // 215-5 (audit H-3/H-4): honest bounds + the trust boundary the
  // reader must know — statuses are lifted from canonical seq slots,
  // and writer authentication lives at the ledger layer, not here.
  "caps: ≤256 hops / ≤4096 events",
  "status lifted from canonical slots — writer trust at ledger layer",
  // 216-3 (audit M-9): the pay leg echoes what the settle wrote — the
  // vitrine does not independently verify the chain tx.
  "pay/txHash are ledger-asserted — not independently chain-verified",
] as const;

export const ShipmentReplayResponseSchema = z.object({
  shipmentId: z.string().min(1).max(256),
  /** The party that created + funded the shipment. */
  client: z.string().regex(ADDRESS),
  status: z.enum(SHIPMENT_REPLAY_STATUSES),
  timeline: z.array(ReplayTimelineEntrySchema),
  hops: z.array(ReplayHopSchema),
  aggregate: ReplayAggregateSchema,
  /** Optional public asset lineage projection (239-5). */
  lineage: ReplayLineageSchema.optional(),
  /** Optional public measurement rows resolved from temperature custody
   *  evidence (240-5). Rows are artifact/ingest verification projections,
   *  never proof that the physical value is true. */
  measurements: z.array(ReplayMeasurementSchema).optional(),
  /** Always non-empty (D-215-3): the vitrine declares its own limits. */
  limits: z.array(z.string().min(1).max(256)).min(1),
});
export type ShipmentReplayResponse = z.infer<typeof ShipmentReplayResponseSchema>;
