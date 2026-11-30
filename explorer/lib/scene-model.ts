/**
 * EPIC-268 / SLICE-268-03 — SceneModel: the adapter's output shape
 * (D-266-24, r4 Q2). Pure PRESENTATION vocabulary — geometry keys,
 * labels, semantic kinds — and a mandatory `sourceRef` back-pointer
 * to the canonical id on every entity (domain→presentation link,
 * G22-style).
 *
 * The typing invariant IS the trust guarantee: no SceneNode/Edge/
 * Asset field can carry trust/status/verdict/economics — strictObject
 * rejects any such key an adapter might try to write (G52: adapters
 * read trust, never write it). Trust chrome reads the canonical
 * projection joined by sourceRef — never the scene model.
 */
import { z } from "zod";
import { SourceRefSchema } from "./contract";

const entityId = z.string().min(1).max(160);
const kindKey = z.string().min(1).max(64);
const label = z.string().min(1).max(256);

export const SCENE_NODE_TYPES = [
  "process",
  "step",
  "actor",
  "hub",
  "asset",
] as const;
export type SceneNodeType = (typeof SCENE_NODE_TYPES)[number];

export const SceneNodeSchema = z.strictObject({
  nodeId: entityId,
  nodeType: z.enum(SCENE_NODE_TYPES),
  label,
  sourceRef: SourceRefSchema,
  /** Domain-derived placement key (e.g. processId, hop slot name) —
   *  the renderer joins it to the package's curated slot layout
   *  (268-04); the adapter never emits raw coordinates. */
  bindingKey: kindKey.optional(),
});
export type SceneNode = z.infer<typeof SceneNodeSchema>;

export const SceneEdgeSchema = z.strictObject({
  edgeId: entityId,
  from: entityId,
  to: entityId,
  /** Semantic edge kind (handoff, dependency, route) — styling comes
   *  from the package's presentation section, keyed on this. */
  kind: kindKey,
  label: label.optional(),
  sourceRef: SourceRefSchema,
});
export type SceneEdge = z.infer<typeof SceneEdgeSchema>;

export const SceneAssetSchema = z.strictObject({
  assetId: entityId,
  kind: kindKey,
  label,
  sourceRef: SourceRefSchema,
  /** Node currently hosting the asset (visual carrier, D-266-6). */
  hostNodeId: entityId.optional(),
});
export type SceneAsset = z.infer<typeof SceneAssetSchema>;

export const SceneModelSchema = z.strictObject({
  nodes: z.array(SceneNodeSchema).max(2048),
  edges: z.array(SceneEdgeSchema).max(4096),
  assets: z.array(SceneAssetSchema).max(1024),
});
export type SceneModel = z.infer<typeof SceneModelSchema>;
