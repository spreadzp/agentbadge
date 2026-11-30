/**
 * SLICE-245-9 R2 (EPIC-245): journal→instance projection — split
 * from instance.ts for the max-lines limit (same module;
 * instance.ts re-exports the public surface). Init-row identity,
 * done/failed derivation and reconstructInstance live here —
 * instance.ts keeps getProcess/startProcess/journalInstancePort.
 */
import { PROCESS_CANCEL_STEP_ID } from "./commands";
import type { JournalEntryStatus, JournalEntryView } from "./ports";
import type { ActorRef, RuntimeWorkflowDefinition } from "./types";
import type { ProcessInstance } from "./instance";

// ---------- lifecycle (journal-derived, 245-4) ----------

/** Un-representable as a workflow stepId (STEP_ID_RE bans '$'). */
export const PROCESS_INIT_STEP_ID = "$init";
export const PROCESS_INIT_KIND = "StartProcess";
export const initCommandId = (pid: string): string => `init:${pid}`;

export interface ProcessInitPayload {
  workflowId: string;
  version: string;
  /** Content hash of the definition at start (245-9 audit M-6):
   *  a redeploy mutating (id, version) shows as drift on read. */
  definitionHash?: string;
  context?: Record<string, unknown>;
  /** REQUIRED (R3 H-5): the recorded starter is the cancel
   *  authority — an initiator-less process can never be cancelled. */
  initiator: ActorRef;
}

/**
 * Init row identity is EXACT (245-9 audit H-4): a row is the init
 * record only when it is OUR deterministic id in a landed terminal
 * state — a caller-squatted $init/StartProcess row (different
 * commandId, non-DONE, or malformed payload) never counts.
 */
export const isInitRow = (e: JournalEntryView, pid: string): boolean =>
  e.stepId === PROCESS_INIT_STEP_ID &&
  e.kind === PROCESS_INIT_KIND &&
  e.status === "DONE" &&
  e.commandId === initCommandId(pid);

/** doneSteps — real steps only; lifecycle markers never collide. */
const LIFECYCLE_STEP_IDS = new Set([
  PROCESS_INIT_STEP_ID,
  PROCESS_CANCEL_STEP_ID,
]);
const doneStepsOf = (rows: JournalEntryView[]): Set<string> =>
  new Set(
    rows
      .filter(
        (r) => r.status === "DONE" && !LIFECYCLE_STEP_IDS.has(r.stepId),
      )
      .map((r) => r.stepId),
  );

/** A landed CancelProcess row is the terminal cancel marker (H-2). */
const isCancelled = (rows: JournalEntryView[]): boolean =>
  rows.some(
    (r) =>
      r.status === "DONE" &&
      r.stepId === PROCESS_CANCEL_STEP_ID &&
      r.kind === "CancelProcess",
  );

/**
 * Rebuild a ProcessInstance from its journal history. `def` may be
 * undefined (definition removed or not yet registered) — the result
 * stays honest: currentSteps empty, status derived from rows alone.
 */
export function reconstructInstance(
  processInstanceId: string,
  rows: JournalEntryView[],
  def: RuntimeWorkflowDefinition | undefined,
  init: ProcessInitPayload,
): ProcessInstance {
  const done = doneStepsOf(rows);
  const cancelled = isCancelled(rows);
  const allDone =
    def !== undefined && def.steps.every((s) => done.has(s.stepId));
  // Latest-per-step failure, TERMINAL rows only (R3 H-1): only a
  // DONE can supersede a FAILED — a CANCELLED denial row or a
  // RUNNING retry (incl. the currently-claimed command) must not
  // mask the halt, or a halted process silently re-executes / reads
  // ACTIVE forever. Live retries are handled by the PENDING|RUNNING
  // gate below: while one exists the status stays ACTIVE.
  const latestByStep = new Map<string, JournalEntryStatus>();
  for (const r of rows) {
    if (!LIFECYCLE_STEP_IDS.has(r.stepId) && (r.status === "DONE" || r.status === "FAILED"))
      latestByStep.set(r.stepId, r.status);
  }
  const unresolvedFailure = [...latestByStep.entries()].some(
    ([s, st]) => st === "FAILED" && !done.has(s),
  );
  const halted =
    !allDone &&
    !cancelled &&
    unresolvedFailure &&
    !rows.some((r) => r.status === "PENDING" || r.status === "RUNNING");
  const currentSteps =
    def && !cancelled
      ? def.steps
          .filter(
            (s) =>
              !done.has(s.stepId) &&
              s.dependsOn.every((d) => done.has(d)),
          )
          .map((s) => s.stepId)
      : [];
  return {
    id: processInstanceId,
    workflowId: init.workflowId,
    version: init.version,
    currentSteps,
    status: allDone
      ? "COMPLETED"
      : cancelled
        ? "CANCELLED"
        : halted
          ? "FAILED"
          : "ACTIVE",
    ...(init.context ? { context: init.context } : {}),
    initiator: init.initiator,
  };
}
