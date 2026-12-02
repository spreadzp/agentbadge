/**
 * SLICE-239-3 (D-239-Q1): server-side asset operation contracts.
 *
 * These are contract-mirror schemas/types, not a process-contracts package
 * link (D-235-12). The database package owns thin persistence; this module
 * owns operation validation, exact mass conservation, and duplicate policy.
 */
import { z } from "zod";
import { canonicalJson } from "./canonical-json";

const NAMESPACE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const REFERENCE_TYPE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ASSET_TYPE_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const DIGEST_VALUE_RE = /^(0x)?[0-9a-fA-F]+$/;
/** Decimal quantity as a string — never a float/number (D-235-32). */
export const DECIMAL_STRING_RE = /^-?(0|[1-9]\d*)(\.\d+)?$/;

export const OperationExternalReferenceSchema = z
  .object({
    namespace: z.string().min(3).max(255).regex(NAMESPACE_RE),
    referenceType: z.string().min(1).max(64).regex(REFERENCE_TYPE_RE),
    value: z.string().min(1).max(512),
  })
  .strict();

/** AssetRef mirror — identity only; contentDigest is not persisted in v1. */
export const OperationAssetRefSchema = z
  .object({
    assetType: z.string().min(3).max(128).regex(ASSET_TYPE_RE),
    domain: z.string().min(1).max(64).regex(DOMAIN_RE),
    externalReferences: z.array(OperationExternalReferenceSchema).min(1).max(64),
    contentDigest: z
      .object({
        algorithm: z.string().min(1).max(32),
        value: z.string().min(1).max(256).regex(DIGEST_VALUE_RE),
      })
      .strict()
      .optional(),
  })
  .strict();

const quantity = z.string().min(1).max(64).regex(DECIMAL_STRING_RE);
const unit = z.string().min(1).max(64);

export const OPERATION_EVENT_REF_MAX_DEPTH = 32;
export const OPERATION_EVENT_REF_MAX_BYTES = 8192;
const operationRefBytes = new TextEncoder();

function jsonValueShapeError(
  value: unknown,
  depth: number,
  active: Set<object>,
): string | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? null : "must contain only finite JSON numbers";
  }
  if (typeof value !== "object") {
    return "must be a plain JSON value";
  }
  if (depth > OPERATION_EVENT_REF_MAX_DEPTH) {
    return `must not nest deeper than ${OPERATION_EVENT_REF_MAX_DEPTH} levels`;
  }
  if (active.has(value)) return "must not contain circular references";

  let entries: unknown[];
  if (Array.isArray(value)) {
    const hasNonIndexKey = Object.keys(value).some((key) => {
      const index = Number(key);
      return (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= value.length ||
        String(index) !== key
      );
    });
    if (hasNonIndexKey) {
      return "must contain only plain JSON arrays without extra properties";
    }
    entries = value;
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return "must contain only plain JSON objects";
    }
    entries = Object.values(value as Record<string, unknown>);
  }

  active.add(value);
  for (const entry of entries) {
    const error = jsonValueShapeError(entry, depth + 1, active);
    if (error) {
      active.delete(value);
      return error;
    }
  }
  active.delete(value);
  return null;
}

function operationEventRefError(value: unknown): string | null {
  if (value === undefined || value === null) return "is required";
  const shapeError = jsonValueShapeError(value, 0, new Set());
  if (shapeError) return shapeError;
  const serialized = canonicalJson(value);
  if (operationRefBytes.encode(serialized).length > OPERATION_EVENT_REF_MAX_BYTES) {
    return `must serialize to at most ${OPERATION_EVENT_REF_MAX_BYTES} bytes`;
  }
  return null;
}

/** Opaque operation identity, constrained to bounded plain JSON so memory and
 *  JSONB persistence have the same value semantics and canonical comparison
 *  cannot be made unbounded or recursive. */
const operationEventRef = z.unknown().superRefine((value, ctx) => {
  const error = operationEventRefError(value);
  if (error) {
    ctx.addIssue({ code: "custom", message: `operationEventRef ${error}` });
  }
});

export const AssetQuantityInputSchema = z
  .object({
    assetRef: OperationAssetRefSchema,
    quantity,
    unit,
  })
  .strict();

/** Split input carries the measured parent total explicitly: Asset itself
 *  is identity-only, so conservation cannot be derived from the registry. */
export const SplitAssetInputSchema = z
  .object({
    parent: AssetQuantityInputSchema,
    children: z.array(AssetQuantityInputSchema).min(1).max(64),
    operationEventRef,
    tenant: z.string().min(1).max(128).optional(),
  })
  .strict();

/** Merge input carries the measured child total explicitly for the same reason. */
export const MergeAssetsInputSchema = z
  .object({
    parents: z.array(AssetQuantityInputSchema).min(1).max(64),
    child: AssetQuantityInputSchema,
    operationEventRef,
    tenant: z.string().min(1).max(128).optional(),
  })
  .strict();

export type AssetQuantityInput = z.infer<typeof AssetQuantityInputSchema>;
export type SplitAssetInput = z.infer<typeof SplitAssetInputSchema>;
export type MergeAssetsInput = z.infer<typeof MergeAssetsInputSchema>;

export interface AssetStoreReference {
  namespace: string;
  referenceType: string;
  value: string;
}

export interface RegisteredAsset {
  id: string;
  tenant: string;
  domain: string;
  assetType: string;
  externalReferences: AssetStoreReference[];
}

export interface AssetRelationshipEdge {
  id: string;
  parentAssetId: string;
  childAssetId: string;
  relationType: string;
  operationEventRef: unknown;
  quantity: string | null;
  unit: string | null;
}

/** Narrow structural port satisfied by @agentbadge/database AssetStore. */
export interface AssetLineageStorePort {
  registerAsset(input: {
    tenant?: string;
    domain: string;
    assetType: string;
    externalReferences: AssetStoreReference[];
  }): Promise<RegisteredAsset>;
  findByRef(ref: AssetStoreReference & { tenant?: string }): Promise<RegisteredAsset | null>;
  getById(assetId: string): Promise<RegisteredAsset | null>;
  withAssetWriteTransaction<T>(
    fn: (store: AssetLineageStorePort) => Promise<T>,
  ): Promise<T>;
  addRelationship(input: {
    parentAssetId: string;
    childAssetId: string;
    relationType: string;
    operationEventRef: unknown;
    quantity?: string;
    unit?: string;
  }): Promise<AssetRelationshipEdge>;
  childrenOf(parentAssetId: string): Promise<AssetRelationshipEdge[]>;
  parentsOf(childAssetId: string): Promise<AssetRelationshipEdge[]>;
}

export const ASSET_OPERATION_ERROR = {
  INPUT_INVALID: "ASSET_OPERATION_INPUT_INVALID",
  OPERATION_REF_REQUIRED: "ASSET_OPERATION_REF_REQUIRED",
  CONSERVATION_VIOLATION: "ASSET_CONSERVATION_VIOLATION",
  UNIT_MISMATCH: "ASSET_UNIT_MISMATCH",
  OPERATION_DUPLICATE: "ASSET_OPERATION_DUPLICATE",
  PARENT_ALREADY_SPLIT: "ASSET_PARENT_ALREADY_SPLIT",
  IDENTITY_MISMATCH: "ASSET_IDENTITY_MISMATCH",
  CYCLE_DETECTED: "ASSET_CYCLE_DETECTED",
  CYCLE_CHECK_TRUNCATED: "ASSET_CYCLE_CHECK_TRUNCATED",
  STORE_ERROR: "ASSET_STORE_ERROR",
} as const;
export type AssetOperationErrorCode =
  (typeof ASSET_OPERATION_ERROR)[keyof typeof ASSET_OPERATION_ERROR] | string;

export interface AssetOperationRejection {
  code: AssetOperationErrorCode;
  message: string;
  field?: string;
}

export interface AssetOperationSuccess {
  ok: true;
  operation: "split" | "merge";
  assets: { parentIds: string[]; childIds: string[] };
  relationships: AssetRelationshipEdge[];
}

export type AssetOperationResult =
  | AssetOperationSuccess
  | { ok: false; rejection: AssetOperationRejection };
