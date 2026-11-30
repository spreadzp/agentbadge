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

import { PROCESS_INSTANCE_ID_RE } from "./commands";
import type {
  InstancePort,
  JournalEntryView,
  JournalPort,
} from "./ports";
import type { ActorRef, RuntimeWorkflowDefinition } from "./types";
import { canonicalJson, definitionHash } from "./workflows/registry";
import {
  initCommandId,
  isInitRow,
  PROCESS_INIT_KIND,
  PROCESS_INIT_STEP_ID,
  reconstructInstance,
  type ProcessInitPayload,
} from "./instance-project";

// Moved to instance-project.ts for the max-lines limit (same
// module — re-export keeps the import surface unchanged).
export {
  PROCESS_INIT_KIND,
  PROCESS_INIT_STEP_ID,
  reconstructInstance,
  type ProcessInitPayload,
} from "./instance-project";

export type ProcessStatus = "ACTIVE" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface ProcessInstance {
  id: string;
  workflowId: string;
  /** Semver of the definition this instance was started against. */
  version: string;
  currentSteps: string[];
  status: ProcessStatus;
  /** Caller-supplied start context — opaque to the kernel (adapters
   *  bind payload ids to it, e.g. context.shipmentId — R2 H-3). */
  context?: Record<string, unknown>;
  /** The actor recorded at start — the cancel authority (R2 H-1). */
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
  /**
   * Start authorization seam — REQUIRED (R3 H-5): an absent seam
   * must never compile, because "absent → open" let every caller
   * mint instances with a self-chosen initiator/context. Wiring
   * compares `initiator` to the authenticated caller.
   */
  authorizeStart: (args: {
    initiator?: ActorRef;
    workflowId: string;
    version: string;
    context?: Record<string, unknown>;
  }) => { ok: true } | { ok: false; code: string; message: string };
  /**
   * Version derivation — REQUIRED (R3 H-5): when the caller passes
   * version "auto", wiring resolves the definition version from the
   * start context (e.g. supply-chain → 1.0.0-h<hopCount>) — the
   * first caller can't pin a weaker shape onto a bound pid.
   */
  resolveStartVersion: (
    workflowId: string,
    context?: Record<string, unknown>,
  ) => string | undefined;
}

export const newProcessInstanceId = (): string => `proc:${randomUUID()}`;

/**
 * Read windows (R3 H-3): history reads are bounded — past the cap
 * the oldest rows fall out of the window. Reconstruction needs the
 * NEWEST rows (they decide status), so a windowed read must never
 * be treated as complete: checks deny HISTORY_TRUNCATED when the
 * read hits the cap; the init row is fetched by point lookup.
 */
export const HISTORY_READ_LIMIT = 5_000;
export const PROCESS_HISTORY_CAP = 2_000;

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
  /** REQUIRED (R3 H-5): the recorded starter is the cancel
   *  authority — an initiator-less instance can never be cancelled
   *  (wiring returns `none`, fail-closed). */
  initiator: ActorRef;
  /**
   * Caller-chosen id for idempotent start (e.g. shipment-bound —
   * see deriveProcessInstanceId). Default: generated `proc:<uuid>`.
   */
  processInstanceId?: string;
}

/**
 * One-instance-per-binding (R3 H-5): a domain can bind the pid to a
 * business id — `sc:<shipmentId>` makes a second start on the same
 * shipment a replay/REPLAY_MISMATCH, never a second instance. Ids
 * stay inside PROCESS_INSTANCE_ID_RE ([\w:.-]).
 */
export const SHIPMENT_PID_PREFIX = "sc:";
export const shipmentProcessInstanceId = (shipmentId: string): string =>
  `${SHIPMENT_PID_PREFIX}${shipmentId}`;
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
  // version "auto" → wiring derives the definition version from the
  // start context (R2 H-3) — the caller can't pin a weaker shape.
  const version =
    args.version === "auto" && deps.resolveStartVersion
      ? deps.resolveStartVersion(args.workflowId, args.context)
      : args.version;
  if (version === undefined) {
    return {
      ok: false,
      rejection: {
        code: "VERSION_UNRESOLVED",
        message: `version "auto" for ${args.workflowId} did not resolve from context`,
      },
    };
  }
  const def = deps.resolveWorkflow(args.workflowId, version);
  if (!def) {
    return {
      ok: false,
      rejection: {
        code: "WORKFLOW_NOT_FOUND",
        message: `no definition ${args.workflowId}@${version}`,
      },
    };
  }
  const authz = deps.authorizeStart({
    initiator: args.initiator,
    workflowId: args.workflowId,
    version,
    context: args.context,
  });
  if (!authz.ok) {
    return {
      ok: false,
      rejection: { code: authz.code, message: authz.message },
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
    version,
    definitionHash: definitionHash(def),
    ...(args.context ? { context: args.context } : {}),
    initiator: args.initiator,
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
