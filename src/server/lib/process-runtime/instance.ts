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

import type { InstancePort, JournalPort } from "./ports";
import type { ActorRef, RuntimeWorkflowDefinition } from "./types";
import { getProcess } from "./instance-project";

// Moved to instance-project.ts / instance-start.ts for the max-lines
// limit (same module — re-export keeps the import surface unchanged).
export {
  getProcess,
  HISTORY_READ_LIMIT,
  PROCESS_HISTORY_CAP,
  PROCESS_INIT_KIND,
  PROCESS_INIT_STEP_ID,
  reconstructInstance,
  type ProcessInitPayload,
  type ProcessView,
} from "./instance-project";
export {
  SHIPMENT_PID_PREFIX,
  shipmentProcessInstanceId,
  startProcess,
  type StartProcessArgs,
  type StartProcessResult,
} from "./instance-start";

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
    /**
     * The authenticated caller when the entry point has one (R6 H-3):
     * wiring requires caller ≡ initiator — a route must not be able to
     * register a VICTIM's wallet as initiator/cancel authority on a
     * pid it squatted. Callers without auth (tests, internal jobs)
     * omit it and keep the initiator-shape-only checks.
     */
    caller?: ActorRef;
    workflowId: string;
    version: string;
    context?: Record<string, unknown>;
    /**
     * The resolved instance id (R4 audit H-4): wiring enforces the
     * one-instance-per-binding invariant — e.g. supply-chain requires
     * `pid === sc:<context.shipmentId>` so a second start on the same
     * shipment replays instead of forking a parallel instance.
     */
    processInstanceId: string;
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
