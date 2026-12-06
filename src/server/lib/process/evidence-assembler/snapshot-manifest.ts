/**
 * SLICE-244-3 §1 (R3-11, A1, A5, A12): snapshot capture manifest.
 *
 * The manifest is the immutable commitment to the visibility cuts one
 * evaluation is computed over. manifestDigest covers EXACTLY the committed
 * fields — capturedAt/capturedBy are audit-only metadata of the persisting
 * wrapper and never enter the digest. evaluationAt is assigned AFTER the
 * cuts and is runtime-only: never derived from row content, always injected.
 *
 * Pure module: no DB, no wall clock, no Prisma — every nondeterministic
 * input arrives as an argument.
 */
import { jcsCanonical, keccak256Hex } from "../measurement/canonical";

export interface SnapshotManifest {
  shipmentId: string;
  hopIndex: number;
  /** State-machine prefix head — never raw max event seq. */
  eventLogHeadSeq: number;
  /** Contiguous committed visible ingest cut from the 3a store — never a
   *  raw allocator high-water. */
  ingestWatermarkSeq: bigint;
  registryVersion: bigint;
  policyDigest: string;
  /** Assigned after the cuts, monotonic per shipment/hop, runtime-only. */
  evaluationAt: string;
  assemblerVersion: string;
  /** Transitive closure: skew bounds, units table, canonicalizer versions. */
  configVersion: string;
  manifestDigest: string;
}

export type SnapshotManifestInput = Omit<SnapshotManifest, "manifestDigest">;

/** BigInt is not JSON-representable — the digest input serializes the two
 *  bigints as decimal strings. This is part of the committed format: any
 *  change is a new assemblerVersion. */
function digestInput(m: SnapshotManifestInput): Record<string, unknown> {
  return {
    shipmentId: m.shipmentId,
    hopIndex: m.hopIndex,
    eventLogHeadSeq: m.eventLogHeadSeq,
    ingestWatermarkSeq: m.ingestWatermarkSeq.toString(),
    registryVersion: m.registryVersion.toString(),
    policyDigest: m.policyDigest,
    evaluationAt: m.evaluationAt,
    assemblerVersion: m.assemblerVersion,
    configVersion: m.configVersion,
  };
}

/** Deterministic capture: same cuts + versions + evaluationAt → same
 *  manifestDigest bit-for-bit, regardless of object key insertion order
 *  (RFC 8785 JCS). */
export function captureManifest(input: SnapshotManifestInput): SnapshotManifest {
  if (!Number.isInteger(input.hopIndex) || input.hopIndex < 0) {
    throw new Error("captureManifest: hopIndex must be a non-negative integer");
  }
  if (!Number.isInteger(input.eventLogHeadSeq) || input.eventLogHeadSeq < 0) {
    throw new Error("captureManifest: eventLogHeadSeq must be a non-negative integer");
  }
  if (!Number.isFinite(Date.parse(input.evaluationAt))) {
    throw new Error("captureManifest: evaluationAt must be a valid ISO timestamp");
  }
  return {
    ...input,
    manifestDigest: keccak256Hex(jcsCanonical(digestInput(input))),
  };
}

/**
 * evaluationAt discipline (§1): a same-evaluation retry reuses the persisted
 * value exactly; a refresh is a NEW evaluation with a fresh now. Per
 * shipment/hop the value is monotonic non-decreasing — a backwards refresh
 * is an operator/clock integrity error, never silently clamped.
 */
export function resolveEvaluationAt(args: {
  prior?: SnapshotManifest;
  now: string;
  retry: boolean;
}): string {
  if (!Number.isFinite(Date.parse(args.now))) {
    throw new Error("resolveEvaluationAt: now must be a valid ISO timestamp");
  }
  if (!args.prior) return args.now;
  if (args.retry) return args.prior.evaluationAt;
  if (Date.parse(args.now) < Date.parse(args.prior.evaluationAt)) {
    throw new Error(
      `resolveEvaluationAt: monotonicity violation — refresh now (${args.now}) is earlier ` +
      `than persisted evaluationAt (${args.prior.evaluationAt}) for the same shipment/hop`,
    );
  }
  return args.now;
}

export type TemporalInconsistency =
  | { kind: "none" }
  | { kind: "retryable_abort" }
  | { kind: "terminal_ops_error" };

/**
 * A12: a visible row/event timestamp exceeding evaluationAt indicates ingest
 * node clock skew or capture inconsistency. Within the configured node-skew
 * bound the abort is retryable with a fresh evaluationAt; beyond it the
 * error is terminal and requires operator intervention. The bound is
 * inclusive — skew exactly at the bound is still attributable to clock
 * noise rather than corruption.
 */
export function classifyTemporalInconsistency(args: {
  /** visibleTimestamp - evaluationAt in ms; <= 0 means no inconsistency. */
  skewMs: number;
  nodeSkewBoundMs: number;
}): TemporalInconsistency {
  if (args.skewMs <= 0) return { kind: "none" };
  return args.skewMs <= args.nodeSkewBoundMs
    ? { kind: "retryable_abort" }
    : { kind: "terminal_ops_error" };
}
