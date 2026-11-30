/**
 * SLICE-245-9 R2 (EPIC-245): journal→instance projection — split
 * from instance.ts for the max-lines limit (same module;
 * instance.ts re-exports the public surface). Init-row identity,
 * done/failed derivation and reconstructInstance live here —
 * instance.ts keeps getProcess/startProcess/journalInstancePort.
 */
import { PROCESS_CANCEL_STEP_ID } from "./commands";
import type { JournalPort } from "./ports";
import type { JournalEntryStatus, JournalEntryView } from "./ports";
import type { ActorRef, RuntimeWorkflowDefinition } from "./types";
import type { ProcessInstance } from "./instance";
import { definitionHash } from "./workflows/registry";

// ---------- lifecycle (journal-derived, 245-4) ----------

/**
 * Read windows (R3 H-3): history reads are bounded — past the cap
 * the oldest rows fall out of the window. Reconstruction needs the
 * NEWEST rows (they decide status), so a windowed read must never
 * be treated as complete: checks deny HISTORY_TRUNCATED when the
 * read hits the cap; the init row is fetched by point lookup.
 */
export const HISTORY_READ_LIMIT = 5_000;
export const PROCESS_HISTORY_CAP = 2_000;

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

export interface ProcessView {
  instance: ProcessInstance;
  /** Full attempt history, oldest first (init row included). */
  history: JournalEntryView[];
  /** true → the read hit HISTORY_READ_LIMIT — the oldest rows fell
   *  out of the window (R4 audit M-9): consumers must not treat a
   *  truncated history as complete (the init row is still fetched by
   *  point lookup regardless). */
  truncated: boolean;
  /** true → workflow definition could not be resolved on read. */
  definitionMissing: boolean;
  /** true → the registered definition differs from the one the
   *  instance pinned at start (245-9 audit M-6). */
  definitionDrift: boolean;
}

/**
 * getProcess — the lib-first read (D-245-Q6): reconstruct the
 * instance + its journal history. null when the id has no init row.
 */
export async function getProcess(
  processInstanceId: string,
  deps: {
    journal: JournalPort;
    resolveWorkflow: (
      workflowId: string,
      version: string,
    ) => RuntimeWorkflowDefinition | undefined;
  },
): Promise<ProcessView | null> {
  // The init row is a POINT lookup (R3 H-3): the history window is
  // newest-N, so past the cap the oldest row (the init) falls out —
  // a windowed find() would lose the instance entirely.
  const initRow = await deps.journal.getByCommandId(
    initCommandId(processInstanceId),
  );
  if (!initRow || !isInitRow(initRow, processInstanceId)) return null;
  const history = await deps.journal.listByInstance(processInstanceId, {
    limit: HISTORY_READ_LIMIT,
  });
  const init = initRow.payload as ProcessInitPayload;
  if (typeof init.workflowId !== "string" || typeof init.version !== "string") {
    // A squatted init-shaped row is not an init record (audit H-4).
    return null;
  }
  const def = deps.resolveWorkflow(init.workflowId, init.version);
  return {
    instance: reconstructInstance(processInstanceId, history, def, init),
    history,
    truncated: history.length >= HISTORY_READ_LIMIT,
    definitionMissing: def === undefined,
    definitionDrift:
      def !== undefined &&
      typeof init.definitionHash === "string" &&
      definitionHash(def) !== init.definitionHash,
  };
}
