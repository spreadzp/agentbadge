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
 */
import type { ExplorerProcessDetail } from "./contract";
import type { SceneModel } from "./scene-model";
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

export function detailToScene(
  detail: Pick<ExplorerProcessDetail, "steps" | "sourceRef" | "processId">,
): DetailScene {
  const steps = [...detail.steps].sort((a, b) => a.index - b.index);
  const nodeIdFor = (stepId: string) => `step:${stepId}`;

  const model: SceneModel = {
    nodes: steps.map((s) => ({
      nodeId: nodeIdFor(s.stepId),
      nodeType: "step",
      label: s.label ?? s.stepId,
      sourceRef: s.sourceRef ?? {
        type: detail.sourceRef.type,
        id: `${detail.sourceRef.id}#${s.stepId}`,
      },
      bindingKey: s.stepId,
    })),
    edges: steps.slice(1).map((s, i) => {
      const prev = steps[i]!;
      return {
        edgeId: `seq:${prev.stepId}>${s.stepId}`,
        from: nodeIdFor(prev.stepId),
        to: nodeIdFor(s.stepId),
        kind: "sequence",
        sourceRef: {
          type: detail.sourceRef.type,
          id: `${detail.sourceRef.id}#${prev.stepId}>${s.stepId}`,
        },
      };
    }),
    assets: [],
  };

  const mid = (steps.length - 1) / 2;
  const positions: ScenePosition[] = steps.map((s, i) => ({
    slotId: s.stepId,
    x: (i - mid) * STEP_SPACING,
    y: i % 2 === 0 ? -ROW_WIGGLE : ROW_WIGGLE,
    label: s.label ?? s.stepId,
  }));

  return { model, positions, nodeIdFor };
}
