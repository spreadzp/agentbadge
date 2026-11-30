/**
 * SLICE-245-1/245-4 (EPIC-245): ProcessInstance — one running (or
 * finished) execution of a workflow definition. Runtime/technical
 * state only (ADR-03): business truth is derived from the ledger,
 * never from this record.
 *
 * currentSteps lists stepIds currently executable/executing — the DAG
 * admits parallelism between independent branches; per-instance
 * mutations serialize through withProcessLock (245-3, D-245-Q4).
 *
 * Instance persistence is journal-derived (245-4): startProcess
 * writes a DONE "StartProcess" row whose payload carries
 * {workflowId, version, context}; getProcess reconstructs the
 * instance from listByInstance — no separate instance table needed,
 * ADR-03-clean (the journal is technical state).
 */
import { randomUUID } from "node:crypto";

import type { InstancePort, JournalEntryView, JournalPort } from "./ports";
import type { ActorRef, RuntimeWorkflowDefinition } from "./types";

export type ProcessStatus = "ACTIVE" | "COMPLETED" | "FAILED";

export interface ProcessInstance {
  id: string;
  workflowId: string;
  /** Semver of the definition this instance was started against. */
  version: string;
  currentSteps: string[];
  status: ProcessStatus;
  /** Caller-supplied start context — opaque to the kernel. */
  context?: Record<string, unknown>;
}

// ---------- lifecycle (journal-derived, 245-4) ----------

/** Un-representable as a workflow stepId (STEP_ID_RE bans '$'). */
export const PROCESS_INIT_STEP_ID = "$init";
export const PROCESS_INIT_KIND = "StartProcess";
const initCommandId = (pid: string): string => `init:${pid}`;

export interface ProcessInitPayload {
  workflowId: string;
  version: string;
  context?: Record<string, unknown>;
  initiator?: ActorRef;
}

export interface ProcessRuntimeDeps {
  journal: JournalPort;
  resolveWorkflow: (
    workflowId: string,
    version: string,
  ) => RuntimeWorkflowDefinition | undefined;
  /** Test seam — deterministic instance ids. */
  genInstanceId?: () => string;
}

export const newProcessInstanceId = (): string => `proc:${randomUUID()}`;

const isInitRow = (e: JournalEntryView): boolean =>
  e.stepId === PROCESS_INIT_STEP_ID && e.kind === PROCESS_INIT_KIND;

/** doneSteps — real steps only; the init row can never collide. */
const doneStepsOf = (rows: JournalEntryView[]): Set<string> =>
  new Set(
    rows
      .filter((r) => r.status === "DONE" && r.stepId !== PROCESS_INIT_STEP_ID)
      .map((r) => r.stepId),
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
  const allDone =
    def !== undefined && def.steps.every((s) => done.has(s.stepId));
  const halted =
    !allDone &&
    rows.some((r) => r.status === "FAILED") &&
    !rows.some((r) => r.status === "PENDING" || r.status === "RUNNING");
  const currentSteps = def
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
    status: allDone ? "COMPLETED" : halted ? "FAILED" : "ACTIVE",
    ...(init.context ? { context: init.context } : {}),
  };
}

export interface ProcessView {
  instance: ProcessInstance;
  /** Full attempt history, oldest first (init row included). */
  history: JournalEntryView[];
  /** true → workflow definition could not be resolved on read. */
  definitionMissing: boolean;
}

/**
 * getProcess — the lib-first read (D-245-Q6): reconstruct the
 * instance + its journal history. null when the id has no init row.
 */
export async function getProcess(
  processInstanceId: string,
  deps: Pick<ProcessRuntimeDeps, "journal" | "resolveWorkflow">,
): Promise<ProcessView | null> {
  const history = await deps.journal.listByInstance(processInstanceId);
  const initRow = history.find(isInitRow);
  if (!initRow) return null;
  const init = initRow.payload as ProcessInitPayload;
  const def = deps.resolveWorkflow(init.workflowId, init.version);
  return {
    instance: reconstructInstance(processInstanceId, history, def, init),
    history,
    definitionMissing: def === undefined,
  };
}

export interface StartProcessArgs {
  workflowId: string;
  version: string;
  context?: Record<string, unknown>;
  initiator?: ActorRef;
  /**
   * Caller-chosen id for idempotent start (e.g. shipment-bound).
   * Default: generated `proc:<uuid>`.
   */
  processInstanceId?: string;
}
export type StartProcessResult =
  | { ok: true; instance: ProcessInstance; replayed: boolean }
  | {
      ok: false;
      rejection: { code: string; message: string };
    };

/**
 * startProcess — create an instance: validate the definition exists,
 * then journal the deterministic init row (commandId init:<pid> —
 * UNIQUE, so a repeated start replays, never double-creates).
 */
export async function startProcess(
  args: StartProcessArgs,
  deps: ProcessRuntimeDeps,
): Promise<StartProcessResult> {
  const def = deps.resolveWorkflow(args.workflowId, args.version);
  if (!def) {
    return {
      ok: false,
      rejection: {
        code: "WORKFLOW_NOT_FOUND",
        message: `no definition ${args.workflowId}@${args.version}`,
      },
    };
  }
  const pid = args.processInstanceId ?? deps.genInstanceId?.() ?? newProcessInstanceId();
  const payload: ProcessInitPayload = {
    workflowId: args.workflowId,
    version: args.version,
    ...(args.context ? { context: args.context } : {}),
    ...(args.initiator ? { initiator: args.initiator } : {}),
  };
  const ins = await deps.journal.insert({
    commandId: initCommandId(pid),
    processInstanceId: pid,
    stepId: PROCESS_INIT_STEP_ID,
    kind: PROCESS_INIT_KIND,
    status: "DONE",
    payload,
  });
  const view = await getProcess(pid, deps);
  // A duplicate insert still lands here — the recorded init row wins.
  return {
    ok: true,
    instance: view?.instance ??
      reconstructInstance(pid, [], def, payload),
    replayed: ins.duplicate,
  };
}

/**
 * journalInstancePort — the InstancePort backed by journal-derived
 * reconstruction. dispatch uses it (structural); a dedicated instance
 * table can replace it later without touching call sites.
 */
export function journalInstancePort(
  journal: JournalPort,
  resolveWorkflow: ProcessRuntimeDeps["resolveWorkflow"],
): InstancePort {
  return {
    get: async (processInstanceId) => {
      const view = await getProcess(processInstanceId, {
        journal,
        resolveWorkflow,
      });
      return view?.instance ?? null;
    },
  };
}
