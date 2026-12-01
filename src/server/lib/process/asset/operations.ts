/**
 * SLICE-239-3: Split/Merge asset operations with exact mass conservation.
 *
 * Server-side domain layer over the 239-2 thin repositories (D-239-Q1).
 * v1 policy is deliberately strict: exact decimal equality and one UCUM unit
 * across the whole operation; unit conversion/tolerance is later policy work.
 * Asset rows stay identity-only — quantities live exclusively on edges.
 */
import { canonicalJson } from "./canonical-json";
import { lineageCycleRejection } from "./constraints";
import { decimalEquals, sumDecimalStrings } from "./decimal";
import { ensureAssets } from "./registry";
import {
  ASSET_OPERATION_ERROR,
  MergeAssetsInputSchema,
  SplitAssetInputSchema,
  type AssetLineageStorePort,
  type AssetOperationRejection,
  type AssetOperationResult,
  type AssetQuantityInput,
  type MergeAssetsInput,
  type SplitAssetInput,
} from "./types";

export { ASSET_OPERATION_ERROR } from "./types";

const reject = (
  code: string,
  message: string,
  field?: string,
): AssetOperationResult => ({
  ok: false,
  rejection: { code, message, ...(field ? { field } : {}) },
});

function zodRejection(
  issues: readonly { path: PropertyKey[]; message: string }[],
): AssetOperationResult {
  const first = issues[0];
  const field = first?.path.map(String).join(".") || undefined;
  return reject(
    ASSET_OPERATION_ERROR.INPUT_INVALID,
    first?.message ?? "invalid asset operation input",
    field,
  );
}

function storeFailure(err: unknown): AssetOperationResult {
  const e = err as { code?: unknown; message?: unknown };
  return reject(
    typeof e.code === "string" ? e.code : ASSET_OPERATION_ERROR.STORE_ERROR,
    typeof e.message === "string" ? e.message : String(err),
  );
}

function conservationRejection(
  total: AssetQuantityInput,
  parts: readonly AssetQuantityInput[],
  direction: "children" | "parents",
): AssetOperationRejection | null {
  const units = new Set([total.unit, ...parts.map((p) => p.unit)]);
  if (units.size !== 1) {
    return {
      code: ASSET_OPERATION_ERROR.UNIT_MISMATCH,
      message: "v1 exact conservation requires one UCUM unit across the operation",
      field: direction,
    };
  }
  const sum = sumDecimalStrings(parts.map((p) => p.quantity));
  if (sum === null) {
    return {
      code: ASSET_OPERATION_ERROR.INPUT_INVALID,
      message: "quantity must be a canonical decimal string",
      field: direction,
    };
  }
  if (!decimalEquals(sum, total.quantity)) {
    return {
      code: ASSET_OPERATION_ERROR.CONSERVATION_VIOLATION,
      message: `conservation violation: ${direction} sum ${sum} ${total.unit} != total ${total.quantity} ${total.unit}`,
      field: direction,
    };
  }
  return null;
}

function duplicateParticipant(
  ids: readonly string[],
  field: string,
): AssetOperationRejection | null {
  if (new Set(ids).size !== ids.length) {
    return {
      code: ASSET_OPERATION_ERROR.INPUT_INVALID,
      message: "the same asset cannot participate twice in one operation",
      field,
    };
  }
  return null;
}

async function operationAlreadyExists(
  edges: readonly { relationType: string; operationEventRef: unknown }[],
  relationType: "SPLIT_FROM" | "MERGED_FROM",
  operationKey: string,
): Promise<boolean> {
  return edges.some(
    (edge) =>
      edge.relationType === relationType &&
      canonicalJson(edge.operationEventRef) === operationKey,
  );
}

/** Per-process operation mutex; cross-process write serialization is supplied
 *  by AssetStore.withAssetWriteTransaction in the persistence adapter. */
const inFlightOperations = new Map<string, Promise<unknown>>();
async function serializedOperation(
  operationEventRef: unknown,
  body: () => Promise<AssetOperationResult>,
): Promise<AssetOperationResult> {
  const key = canonicalJson(operationEventRef);
  const prior = inFlightOperations.get(key) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(body);
  inFlightOperations.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlightOperations.get(key) === run) inFlightOperations.delete(key);
  }
}

async function splitBody(
  input: SplitAssetInput,
  store: AssetLineageStorePort,
): Promise<AssetOperationResult> {
  const badConservation = conservationRejection(input.parent, input.children, "children");
  if (badConservation) return { ok: false, rejection: badConservation };

  const ensured = await ensureAssets(store, input.tenant, [input.parent, ...input.children]);
  if ("rejection" in ensured) return { ok: false, rejection: ensured.rejection };
  const [parent, ...children] = ensured.assets;
  const parentId = parent!.id;
  const childIds = children.map((a) => a.id);
  if (childIds.includes(parentId)) {
    return reject(ASSET_OPERATION_ERROR.INPUT_INVALID, "self-relationship is forbidden", "children");
  }
  const dup = duplicateParticipant(childIds, "children");
  if (dup) return { ok: false, rejection: dup };

  const operationKey = canonicalJson(input.operationEventRef);
  const existing = await store.childrenOf(parentId);
  if (await operationAlreadyExists(existing, "SPLIT_FROM", operationKey)) {
    return reject(ASSET_OPERATION_ERROR.OPERATION_DUPLICATE, "split operationEventRef already exists");
  }
  for (const childId of childIds) {
    const cycle = await lineageCycleRejection(store, parentId, childId);
    if (cycle) return { ok: false, rejection: cycle };
  }

  const relationships = [];
  for (const [index, childInput] of input.children.entries()) {
    relationships.push(await store.addRelationship({
      parentAssetId: parentId,
      childAssetId: childIds[index]!,
      relationType: "SPLIT_FROM",
      operationEventRef: input.operationEventRef,
      quantity: childInput.quantity,
      unit: childInput.unit,
    }));
  }
  return {
    ok: true,
    operation: "split",
    assets: { parentIds: [parentId], childIds },
    relationships,
  };
}

async function mergeBody(
  input: MergeAssetsInput,
  store: AssetLineageStorePort,
): Promise<AssetOperationResult> {
  const badConservation = conservationRejection(input.child, input.parents, "parents");
  if (badConservation) return { ok: false, rejection: badConservation };

  const ensured = await ensureAssets(store, input.tenant, [...input.parents, input.child]);
  if ("rejection" in ensured) return { ok: false, rejection: ensured.rejection };
  const parents = ensured.assets.slice(0, input.parents.length);
  const child = ensured.assets[input.parents.length]!;
  const parentIds = parents.map((a) => a.id);
  if (parentIds.includes(child.id)) {
    return reject(ASSET_OPERATION_ERROR.INPUT_INVALID, "self-relationship is forbidden", "parents");
  }
  const dup = duplicateParticipant(parentIds, "parents");
  if (dup) return { ok: false, rejection: dup };

  const operationKey = canonicalJson(input.operationEventRef);
  const existing = await store.parentsOf(child.id);
  if (await operationAlreadyExists(existing, "MERGED_FROM", operationKey)) {
    return reject(ASSET_OPERATION_ERROR.OPERATION_DUPLICATE, "merge operationEventRef already exists");
  }
  for (const parentId of parentIds) {
    const cycle = await lineageCycleRejection(store, parentId, child.id);
    if (cycle) return { ok: false, rejection: cycle };
  }

  const relationships = [];
  for (const [index, parentInput] of input.parents.entries()) {
    relationships.push(await store.addRelationship({
      parentAssetId: parentIds[index]!,
      childAssetId: child.id,
      relationType: "MERGED_FROM",
      operationEventRef: input.operationEventRef,
      quantity: parentInput.quantity,
      unit: parentInput.unit,
    }));
  }
  return {
    ok: true,
    operation: "merge",
    assets: { parentIds, childIds: [child.id] },
    relationships,
  };
}

/** Domain rejections are deliberate non-writes: throw through the transaction
 *  boundary so lazy registrations are rolled back too, then restore the
 *  structured rejection outside the persistence adapter. */
class AssetOperationRollback extends Error {
  constructor(readonly result: AssetOperationResult) {
    super("asset operation rejected");
  }
}

async function transactionalOperation(
  store: AssetLineageStorePort,
  body: (tx: AssetLineageStorePort) => Promise<AssetOperationResult>,
): Promise<AssetOperationResult> {
  try {
    return await store.withAssetWriteTransaction(async (tx) => {
      const result = await body(tx);
      if (!result.ok) throw new AssetOperationRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof AssetOperationRollback) return err.result;
    throw err;
  }
}

export async function splitAsset(
  input: SplitAssetInput,
  store: AssetLineageStorePort,
): Promise<AssetOperationResult> {
  try {
    if (input?.operationEventRef === undefined || input?.operationEventRef === null) {
      return reject(ASSET_OPERATION_ERROR.OPERATION_REF_REQUIRED, "operationEventRef is required");
    }
    const parsed = SplitAssetInputSchema.safeParse(input);
    if (!parsed.success) return zodRejection(parsed.error.issues);
    return await serializedOperation(parsed.data.operationEventRef, () =>
      transactionalOperation(store, (tx) => splitBody(parsed.data, tx)),
    );
  } catch (err) {
    return storeFailure(err);
  }
}

export async function mergeAssets(
  input: MergeAssetsInput,
  store: AssetLineageStorePort,
): Promise<AssetOperationResult> {
  try {
    if (input?.operationEventRef === undefined || input?.operationEventRef === null) {
      return reject(ASSET_OPERATION_ERROR.OPERATION_REF_REQUIRED, "operationEventRef is required");
    }
    const parsed = MergeAssetsInputSchema.safeParse(input);
    if (!parsed.success) return zodRejection(parsed.error.issues);
    return await serializedOperation(parsed.data.operationEventRef, () =>
      transactionalOperation(store, (tx) => mergeBody(parsed.data, tx)),
    );
  } catch (err) {
    return storeFailure(err);
  }
}
