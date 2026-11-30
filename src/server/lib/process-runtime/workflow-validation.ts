/**
 * SLICE-245-1 (EPIC-245, D-245-Q1): DAG validator — mirror of
 * packages/process-contracts/src/v1/workflow-validation.ts, kept in
 * lockstep (server does NOT link the package, D-235-12).
 *
 * Separation of concerns: the shape schema guarantees steps[] is
 * non-empty; this validator enforces DAG semantics — unique stepIds,
 * dependsOn edges pointing at existing steps, acyclicity with the
 * exact cycle reported. A syntactically invalid graph must still
 * PARSE so the validator can report precise issues (D-235-6).
 * Consumed by the workflow registry (245-4).
 */
import type { RuntimeWorkflowDefinition } from "./types";

export const WORKFLOW_ISSUE_CODES = [
  "WORKFLOW_CYCLE",
  "WORKFLOW_DANGLING_DEPENDENCY",
  "WORKFLOW_DUPLICATE_STEP_ID",
  "WORKFLOW_BAD_CONFIG",
] as const;
export type WorkflowIssueCode = (typeof WORKFLOW_ISSUE_CODES)[number];

export interface WorkflowValidationIssue {
  code: WorkflowIssueCode;
  message: string;
  stepId?: string;
}

/** Returns [] for a valid workflow definition. */
export const validateRuntimeWorkflow = (
  wf: RuntimeWorkflowDefinition,
): WorkflowValidationIssue[] => {
  const issues: WorkflowValidationIssue[] = [];
  const seen = new Map<string, number>();

  wf.steps.forEach((s, i) => {
    const prev = seen.get(s.stepId);
    if (prev !== undefined) {
      issues.push({
        code: "WORKFLOW_DUPLICATE_STEP_ID",
        stepId: s.stepId,
        message: `stepId "${s.stepId}" declared twice (steps[${prev}] and steps[${i}])`,
      });
    } else {
      seen.set(s.stepId, i);
    }
  });

  // Config sanity at registration (R3 M-7): allowedKinds must be a
  // non-empty array of non-empty strings — a malformed declaration
  // is a definition bug, not a runtime foot-gun (the kernel leg
  // denies non-array shapes anyway, but the author should learn at
  // deploy time, not on a denied command).
  for (const s of wf.steps) {
    // R4 audit M-7: wait/timeout steps in a REGISTERED definition
    // must pin their schedule in config — the executors' payload
    // fallback exists for ad-hoc defs only; a shipped def that lets
    // any caller pick the wake/deadline time delegates scheduling
    // to the caller.
    if (s.stepType === "system.wait" && s.config?.until === undefined) {
      issues.push({
        code: "WORKFLOW_BAD_CONFIG",
        stepId: s.stepId,
        message: `step "${s.stepId}" (system.wait) must pin config.until`,
      });
    }
    if (s.stepType === "system.timeout" && s.config?.deadline === undefined) {
      issues.push({
        code: "WORKFLOW_BAD_CONFIG",
        stepId: s.stepId,
        message: `step "${s.stepId}" (system.timeout) must pin config.deadline`,
      });
    }
    const ak = s.config?.allowedKinds;
    if (ak === undefined) continue;
    if (
      !Array.isArray(ak) ||
      ak.length === 0 ||
      !ak.every((k) => typeof k === "string" && k.length > 0) ||
      new Set(ak).size !== ak.length
    ) {
      issues.push({
        code: "WORKFLOW_BAD_CONFIG",
        stepId: s.stepId,
        message: `step "${s.stepId}" declares malformed config.allowedKinds (must be a non-empty array of unique non-empty strings)`,
      });
    }
  }

  const ids = new Set(wf.steps.map((s) => s.stepId));
  const edges = new Map<string, string[]>();
  for (const s of wf.steps) {
    edges.set(s.stepId, s.dependsOn);
    for (const dep of s.dependsOn) {
      if (!ids.has(dep)) {
        issues.push({
          code: "WORKFLOW_DANGLING_DEPENDENCY",
          stepId: s.stepId,
          message: `step "${s.stepId}" depends on unknown stepId "${dep}"`,
        });
      }
    }
  }

  // DFS 3-color cycle detection; report the exact cycle path.
  const color = new Map<string, 0 | 1 | 2>(); // 1 = in-stack
  const stack: string[] = [];
  const reported = new Set<string>();

  const dfs = (node: string): void => {
    color.set(node, 1);
    stack.push(node);
    for (const dep of edges.get(node) ?? []) {
      if (color.get(dep) === 1) {
        const start = stack.indexOf(dep);
        const cycle = [...stack.slice(start), dep];
        const key = cycle.join("→");
        if (!reported.has(key)) {
          reported.add(key);
          issues.push({
            code: "WORKFLOW_CYCLE",
            stepId: dep,
            message: `cycle detected: ${key}`,
          });
        }
      } else if (color.get(dep) === undefined) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(node, 2);
  };

  for (const s of wf.steps) {
    if (color.get(s.stepId) === undefined) dfs(s.stepId);
  }

  return issues;
};
