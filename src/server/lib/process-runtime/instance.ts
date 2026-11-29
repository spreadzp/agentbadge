/**
 * SLICE-245-1 (EPIC-245): ProcessInstance — one running (or finished)
 * execution of a workflow definition. Runtime/technical state only
 * (ADR-03): business truth is derived from the ledger, never from
 * this record.
 *
 * currentSteps lists stepIds currently executable/executing — the DAG
 * admits parallelism between independent branches; per-instance
 * mutations serialize through withProcessLock (245-3, D-245-Q4).
 * Persistence/instance-store arrives with the journal (245-2) and
 * startProcess (245-4).
 */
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
