/**
 * EPIC-268 / SLICE-268-03 — AdapterRegistry: adapterId → trusted impl.
 *
 * Code registry only (G48): registration is a code change here,
 * shipped with the application — no dynamic loading, no package-side
 * code, no remote fetch. `builtin:composite:a+b` resolves to a
 * delegating adapter that partitions cards per child type.
 */
import type { DomainProjection, MapAdapter } from "./adapter";
import { AdapterError } from "./adapter";
import type { ExplorerSourceType, ViewContext } from "./contract";
import type { SceneModel } from "./scene-model";
import { BUILTIN_ADAPTERS } from "./adapters/builtin";

/** Null-prototype table: adapterIds come from package content —
 *  "constructor"/"__proto__" must not resolve to Object.prototype
 *  members (268-08 audit M-4). */
const REGISTRY: Readonly<Record<string, MapAdapter>> = Object.assign(
  Object.create(null),
  Object.fromEntries(BUILTIN_ADAPTERS.map((a) => [a.adapterId, a])),
);

const COMPOSITE_PREFIX = "builtin:composite:";

/** Composite adapter for multi-source mounts: runs each child on the
 *  cards of its own projection type, merges the models. Children are
 *  resolved through the same registry — composite of unknowns fails. */
function compositeAdapter(
  adapterId: string,
  children: MapAdapter[],
): MapAdapter {
  return {
    adapterId,
    projectionType: children[0]!.projectionType,
    // Marking propagates: a composite containing a fixture child is
    // itself fixture data (268-08 H-1).
    ...(children.some((c) => c.dataOrigin === "FIXTURE")
      ? { dataOrigin: "FIXTURE" as const }
      : {}),
    transform(projection: DomainProjection, ctx: ViewContext): SceneModel {
      if (projection.kind !== "process-cards") {
        throw new AdapterError(
          "UNSUPPORTED_PROJECTION",
          `composite adapter "${adapterId}" serves process-cards`,
        );
      }
      const merged: SceneModel = { nodes: [], edges: [], assets: [] };
      for (const child of children) {
        const subset = projection.cards.filter(
          (c) => c.sourceRef.type === child.projectionType,
        );
        const part = child.transform(
          { kind: "process-cards", cards: subset },
          ctx,
        );
        merged.nodes.push(...part.nodes);
        merged.edges.push(...part.edges);
        merged.assets.push(...part.assets);
      }
      return merged;
    },
  };
}

/** Resolve an adapterId to a trusted impl — exact key first, then
 *  composite expansion. Unknown ids return undefined (mount refuses
 *  them as UNKNOWN_ADAPTER before this point anyway). */
export function resolveAdapter(adapterId: string): MapAdapter | undefined {
  const exact = Object.hasOwn(REGISTRY, adapterId)
    ? REGISTRY[adapterId]
    : undefined;
  if (exact) return exact;
  if (!adapterId.startsWith(COMPOSITE_PREFIX)) return undefined;
  const childIds = adapterId
    .slice(COMPOSITE_PREFIX.length)
    .split("+")
    .filter(Boolean);
  const children = childIds.map((id) =>
    Object.hasOwn(REGISTRY, `builtin:${id}`)
      ? REGISTRY[`builtin:${id}`]
      : undefined,
  );
  if (children.length === 0 || children.some((c) => c === undefined)) {
    return undefined;
  }
  return compositeAdapter(adapterId, children as MapAdapter[]);
}

export function isRegisteredAdapter(adapterId: string): boolean {
  return resolveAdapter(adapterId) !== undefined;
}

export function listAdapters(): {
  adapterId: string;
  projectionType: ExplorerSourceType;
}[] {
  return Object.values(REGISTRY).map((a) => ({
    adapterId: a.adapterId,
    projectionType: a.projectionType,
  }));
}
