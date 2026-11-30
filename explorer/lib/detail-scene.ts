/**
 * EPIC-268 / SLICE-268-05 — process detail → mini SceneModel.
 *
 * Pure presentation transform for the detail surface's replay
 * canvas: one node per declared step (ordered by the step's own
 * `index` — declared topology, not invented), one edge per
 * consecutive index pair (kind "sequence"). Every entity carries a
 * sourceRef derived from canonical ids — steps without their own
 * sourceRef get a derived `processRef#stepId` back-pointer.
 *
 * Steps have no curated coordinates in v1 data — the layout is a
 * deterministic row authored by THIS transform (presentation
 * ordering of a declared sequence, not invented world positions).
 *
 * 268-08 audit: entity ids are INDEX-derived (`step:N`), not
 * `step:${stepId}` — a 160-char stepId would overflow the scene
 * entity-id cap; the join key stays deterministic and the real
 * stepId survives in label/sourceRef. Source refs are cloned
 * (shared unfrozen objects must not leak into the model) and the
 * finished model is re-validated through SceneModelSchema — the
 * same boundary adapters are held to.
 */
import type { ExplorerProcessDetail } from "./contract";
import { SceneModelSchema, type SceneModel } from "./scene-model";
import type { ScenePosition } from "./map-package";

export interface DetailScene {
  model: SceneModel;
  /** Deterministic presentation layout for this scene's nodes —
   *  a left-to-right row in declared index order. */
  positions: ScenePosition[];
  /** nodeId for a stepId — used to map replay activeStepIds to
   *  canvas dim state. */
  nodeIdFor: (stepId: string) => string;
}

const STEP_SPACING = 190;
const ROW_WIGGLE = 34; // slight vertical alternation, iso-friendly
/** Derived sourceRef ids share the stepId (the discriminating part);
 *  the shared prefix is truncated if needed to fit the 256-char
 *  SourceRef id cap — stepIds are unique so derived ids stay unique. */
function derivedStepRefId(baseId: string, stepId: string): string {
  const budget = 256 - stepId.length - 1;
  return `${baseId.slice(0, Math.max(0, budget))}#${stepId}`;
}

export function detailToScene(
  detail: Pick<ExplorerProcessDetail, "steps" | "sourceRef" | "processId">,
): DetailScene {
  const steps = [...detail.steps].sort((a, b) => a.index - b.index);
  const nodeIds = new Map<string, string>(
    steps.map((s, i) => [s.stepId, `step:${i}`]),
  );
  const nodeIdFor = (stepId: string) => nodeIds.get(stepId) ?? `step:?`;

  const model: SceneModel = SceneModelSchema.parse({
    nodes: steps.map((s, i) => ({
      nodeId: `step:${i}`,
      nodeType: "step",
      label: s.label ?? s.stepId,
      sourceRef: s.sourceRef
        ? { ...s.sourceRef }
        : {
            type: detail.sourceRef.type,
            id: derivedStepRefId(detail.sourceRef.id, s.stepId),
          },
      bindingKey: `step:${i}`,
    })),
    edges: steps.slice(1).map((s, i) => {
      const prev = steps[i]!;
      return {
        edgeId: `seq:${i}`,
        from: nodeIdFor(prev.stepId),
        to: nodeIdFor(s.stepId),
        kind: "sequence",
        sourceRef: {
          type: detail.sourceRef.type,
          id: derivedStepRefId(
            detail.sourceRef.id,
            `${prev.stepId}>${s.stepId}`,
          ),
        },
      };
    }),
    assets: [],
  });

  const mid = (steps.length - 1) / 2;
  const positions: ScenePosition[] = steps.map((s, i) => ({
    slotId: `step:${i}`,
    x: (i - mid) * STEP_SPACING,
    y: i % 2 === 0 ? -ROW_WIGGLE : ROW_WIGGLE,
    label: s.label ?? s.stepId,
  }));

  return { model, positions, nodeIdFor };
}
