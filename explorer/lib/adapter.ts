/**
 * EPIC-268 / SLICE-268-03 — MapAdapter contract (D-266-24, r4 Q2).
 *
 * An adapter is a small pure transformer: canonical projection in →
 * presentation model out. It is NOT a second backend (r5 11.1) and
 * NOT backend-side transform (rejected r4 — the platform must not
 * own visual logic). Contract-checked, NOT sandboxed (268-08 M-1):
 *
 * - sync pure signature → adapters are in-repo trusted code; a rogue
 *   adapter could still touch globals — purity is by review+lint,
 *   not by runtime isolation;
 * - input AND ctx are deep-frozen clones handed to transform → a
 *   mutation throws loudly AND cannot leak back to the shell's own
 *   context object (the one the trust banner reads);
 * - output is re-validated through SceneModelSchema → a rogue adapter
 *   returning domain/trust fields fails as TRANSFORM_FAILED, its
 *   output never reaches the scene;
 * - unknown projection → AdapterError, never a silent drop.
 */
import type {
  ExplorerProcess,
  ExplorerProcessDetail,
  ExplorerSourceType,
  ViewContext,
} from "./contract";
import { SceneModelSchema, type SceneModel } from "./scene-model";

/** Canonical read models an adapter may consume (267 contract). */
export type DomainProjection =
  | { kind: "process-cards"; cards: readonly ExplorerProcess[] }
  | { kind: "process-detail"; detail: ExplorerProcessDetail };

export const ADAPTER_ERROR_CODES = [
  "UNSUPPORTED_PROJECTION",
  "PROJECTION_MISMATCH",
  "TRANSFORM_FAILED",
] as const;
export type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[number];

export class AdapterError extends Error {
  constructor(
    readonly code: AdapterErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

export interface MapAdapter {
  /** Registry id — must equal the package's bindings.adapterId. */
  readonly adapterId: string;
  /** Canonical projection type this adapter serves. */
  readonly projectionType: ExplorerSourceType;
  /** Adapter-declared data origin (268-08 H-1): FIXTURE output is a
   *  property of the CODE, not a self-declared manifest field — a
   *  package cannot unmark fixture data by omitting the trio. */
  readonly dataOrigin?: "LIVE" | "FIXTURE";
  transform(projection: DomainProjection, ctx: ViewContext): SceneModel;
}

/** Deep-freeze in place: always descends — a shallow-frozen parent
 *  must NOT hide unfrozen children (268-08 M-1). Cycles are safe by
 *  construction (inputs are parsed JSON). */
const deepFreeze = (v: unknown): void => {
  if (v !== null && typeof v === "object") {
    for (const child of Object.values(v)) deepFreeze(child);
    if (!Object.isFrozen(v)) Object.freeze(v);
  }
};

export type AdapterRun =
  | { ok: true; model: SceneModel }
  | { ok: false; error: AdapterError };

/**
 * Execute an adapter under the contract guards: input frozen
 * (read-only canonical projection), output schema-validated (only
 * presentation vocabulary may leave the adapter). Every failure is a
 * typed AdapterError — the scene region renders it honestly.
 */
export function runAdapter(
  adapter: MapAdapter,
  projection: DomainProjection,
  ctx: ViewContext,
): AdapterRun {
  try {
    // The adapter receives FROZEN CLONES — its writes (if any) throw
    // in strict mode and can never mutate the shell's projection or
    // the live trust context (268-08 M-1: proven forgeable before).
    const frozenProjection = structuredClone(projection);
    deepFreeze(frozenProjection);
    const frozenCtx = structuredClone(ctx);
    deepFreeze(frozenCtx);
    const raw = adapter.transform(frozenProjection, frozenCtx);
    const parsed = SceneModelSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        error: new AdapterError(
          "TRANSFORM_FAILED",
          `adapter "${adapter.adapterId}" emitted non-presentation ` +
            `fields — output rejected: ${parsed.error.issues
              .map((i) => i.path.join(".") || i.code)
              .slice(0, 4)
              .join(", ")}`,
        ),
      };
    }
    // Every entity must carry a canonical sourceRef — the schema
    // guarantees presence; empties would pass min(1) on type but not
    // a blank id, which the schema also bounds. No further check
    // needed beyond what SourceRefSchema enforces.
    return { ok: true, model: parsed.data };
  } catch (err) {
    if (err instanceof AdapterError) return { ok: false, error: err };
    return {
      ok: false,
      error: new AdapterError(
        "TRANSFORM_FAILED",
        `adapter "${adapter.adapterId}" threw: ${
          err instanceof Error ? err.message : "unknown"
        }`,
      ),
    };
  }
}

/** Guard helper for impls: refuse a projection kind/domain the
 *  adapter does not serve — explicit, never a silent filter. */
export function expectCards(
  adapter: MapAdapter,
  projection: DomainProjection,
): readonly ExplorerProcess[] {
  if (projection.kind !== "process-cards") {
    throw new AdapterError(
      "UNSUPPORTED_PROJECTION",
      `adapter "${adapter.adapterId}" serves process-cards; got ` +
        `"${projection.kind}"`,
    );
  }
  const foreign = projection.cards.find(
    (c) => c.sourceRef.type !== adapter.projectionType,
  );
  if (foreign) {
    throw new AdapterError(
      "PROJECTION_MISMATCH",
      `adapter "${adapter.adapterId}" serves "${adapter.projectionType}" ` +
        `projections; card ${foreign.processId} is ` +
        `"${foreign.sourceRef.type}"`,
    );
  }
  return projection.cards;
}
