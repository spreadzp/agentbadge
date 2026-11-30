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

import { PROCESS_CANCEL_STEP_ID, PROCESS_INSTANCE_ID_RE } from "./commands";
import type { InstancePort, JournalEntryView, JournalPort } from "./ports";
import type { ActorRef, RuntimeWorkflowDefinition } from "./types";
import { canonicalJson, definitionHash } from "./workflows/registry";

export type ProcessStatus = "ACTIVE" | "COMPLETED" | "FAILED" | "CANCELLED";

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
  /** Content hash of the definition at start (245-9 audit M-6):
   *  a redeploy mutating (id, version) shows as drift on read. */
  definitionHash?: string;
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

/**
 * Init row identity is EXACT (245-9 audit H-4): a row is the init
 * record only when it is OUR deterministic id in a landed terminal
 * state — a caller-squatted $init/StartProcess row (different
 * commandId, non-DONE, or malformed payload) never counts.
 */
const isInitRow = (e: JournalEntryView, pid: string): boolean =>
  e.stepId === PROCESS_INIT_STEP_ID &&
  e.kind === PROCESS_INIT_KIND &&
  e.status === "DONE" &&
  e.commandId === initCommandId(pid);

/** doneSteps — real steps only; lifecycle markers never collide. */
const LIFECYCLE_STEP_IDS = new Set([PROCESS_INIT_STEP_ID, PROCESS_CANCEL_STEP_ID]);
const doneStepsOf = (rows: JournalEntryView[]): Set<string> =>
  new Set(
    rows
      .filter((r) => r.status === "DONE" && !LIFECYCLE_STEP_IDS.has(r.stepId))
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
  const halted =
    !allDone &&
    !cancelled &&
    rows.some((r) => r.status === "FAILED") &&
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
  };
}

export interface ProcessView {
  instance: ProcessInstance;
  /** Full attempt history, oldest first (init row included). */
  history: JournalEntryView[];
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
  deps: Pick<ProcessRuntimeDeps, "journal" | "resolveWorkflow">,
): Promise<ProcessView | null> {
  const history = await deps.journal.listByInstance(processInstanceId);
  const initRow = history.find((e) => isInitRow(e, processInstanceId));
  if (!initRow) return null;
  const init = initRow.payload as ProcessInitPayload;
  if (typeof init.workflowId !== "string" || typeof init.version !== "string") {
    // A squatted init-shaped row is not an init record (audit H-4).
    return null;
  }
  const def = deps.resolveWorkflow(init.workflowId, init.version);
  return {
    instance: reconstructInstance(processInstanceId, history, def, init),
    history,
    definitionMissing: def === undefined,
    definitionDrift:
      def !== undefined &&
      typeof init.definitionHash === "string" &&
      definitionHash(def) !== init.definitionHash,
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
  // The pid becomes a journal key — it must re-parse everywhere
  // (commands, sweeper, ops route); reject ids outside the contract.
  if (!PROCESS_INSTANCE_ID_RE.test(pid)) {
    return {
      ok: false,
      rejection: {
        code: "INVALID_INSTANCE_ID",
        message: `processInstanceId "${pid.slice(0, 64)}" is not a valid id`,
      },
    };
  }
  const payload: ProcessInitPayload = {
    workflowId: args.workflowId,
    version: args.version,
    definitionHash: definitionHash(def),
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
  // A duplicate is a replay ONLY for an identical request (audit
  // M-5): a same-pid start with different workflow/context is a
  // conflict — the recorded init row wins and the caller is told.
  if (ins.duplicate) {
    const recorded = ins.entry.payload as ProcessInitPayload;
    const same =
      canonicalJson({ ...recorded, definitionHash: undefined }) ===
      canonicalJson({ ...payload, definitionHash: undefined });
    if (!same) {
      return {
        ok: false,
        rejection: {
          code: "REPLAY_MISMATCH",
          message: `instance ${pid} exists with different start parameters`,
        },
      };
    }
  }
  const view = await getProcess(pid, deps);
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
