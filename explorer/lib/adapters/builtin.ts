/**
 * EPIC-268 / SLICE-268-03 — builtin card adapters (reference impls).
 *
 * Minimal honest transforms for the two v1 projection types: each
 * published process card → one scene node carrying the card's
 * canonical sourceRef verbatim. The card list carries no topology —
 * edges/assets stay empty rather than invented (no fabricated
 * structure; domain adapters with real topology land in 270).
 */
import type { MapAdapter, DomainProjection } from "../adapter";
import { expectCards } from "../adapter";
import { fixtureAdapter } from "./fixture";
import type { SceneModel, SceneNode } from "../scene-model";

const cardToNode = (card: {
  processId: string;
  sourceRef: { type: string; id: string };
}): SceneNode => ({
  nodeId: `proc:${card.processId}`,
  nodeType: "process",
  label: card.processId,
  sourceRef: { type: card.sourceRef.type, id: card.sourceRef.id },
  bindingKey: card.processId,
});

/** Shared card-list transform — the v1 builtins differ only in the
 *  projection type they serve (checked by expectCards). */
const cardsToModel = (
  adapter: MapAdapter,
  projection: DomainProjection,
): SceneModel => ({
  nodes: expectCards(adapter, projection).map(cardToNode),
  edges: [],
  assets: [],
});

const shipmentAdapter: MapAdapter = {
  adapterId: "builtin:shipment",
  projectionType: "shipment",
  transform: (projection) => cardsToModel(shipmentAdapter, projection),
};

const processDemoTaskAdapter: MapAdapter = {
  adapterId: "builtin:process-demo-task",
  projectionType: "process-demo-task",
  transform: (projection) =>
    cardsToModel(processDemoTaskAdapter, projection),
};

export const BUILTIN_ADAPTERS: readonly MapAdapter[] = [
  shipmentAdapter,
  processDemoTaskAdapter,
  fixtureAdapter,
];
