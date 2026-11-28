/**
 * EPIC-260 / SLICE-260-1 — process-demo domain service.
 *
 * The legality authority for the slice's invariants:
 * - assignment integrity (D-260-9): the platform AgentRegistration
 *   must exist and be ACTIVE — checked at demo-profile registration
 *   AND again at assignment (a registration revoked between the two
 *   still blocks). Not a claim-gate — baseline integrity only.
 * - binding snapshot (D-260-6): provider/runtime/githubIdentity/
 *   payoutWallet are copied onto the execution row at bind time; the
 *   profile may later change, the binding never rewrites.
 * - payout recipient (D-260-11/20.2): `assignedWallet` has exactly
 *   one writer — `rebindRecipient` (lifecycle.ts), and only after an
 *   AdminAction audit row exists (audit before effect, D-226-3).
 *
 * Multi-entity writes (assignment+binding, transitions+rollup,
 * rebind) live in lifecycle.ts under the stores' atomic section.
 */

import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  EconLedgerStore,
  FinopsStores,
  ProcessDemoAgentRow,
  ProcessDemoExecutionRow,
  ProcessDemoStores,
  ProcessDemoTaskRow,
} from "@agentbadge/database";
import type { AgentRegistrationStore } from "../agent-registration/store";
import {
  PROCESS_DEMO_SOURCE,
  TERMINAL_EXECUTION_STATES,
  type AgentIdentity,
  type DemoTaskCreateInput,
  type ExecutionState,
} from "./contracts";
import type { ProviderAdapter } from "./orchestrate-contracts";
import type {
  EscrowAdapter,
  VerifierAdapter,
  VerdictSigner,
} from "./settlement-contracts";
import { emitEconomicEvent, isoFromMs } from "../econ-ledger/emit";

// ─── Errors ───────────────────────────────────────────────────────

export class ProcessDemoError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ProcessDemoError";
  }
}

export const notFound = (what: string) =>
  new ProcessDemoError(`${what} not found`, "RESOURCE_NOT_FOUND", 404);
export const conflict = (msg: string, code = "CONFLICT") =>
  new ProcessDemoError(msg, code, 409);
export const badInput = (msg: string) =>
  new ProcessDemoError(msg, "INVALID_INPUT", 400);

// ─── Deps ─────────────────────────────────────────────────────────

export interface ProcessDemoDeps {
  stores: ProcessDemoStores;
  /** adminActions audit surface (recipient rebind). */
  finops?: FinopsStores | null;
  /** platform AgentRegistration — integrity check (D-260-9). */
  registrations?: AgentRegistrationStore | null;
  /** econ-ledger emit target; null/disabled → emits are no-ops. */
  ledger?: EconLedgerStore | null;
  /** S3 provider adapters keyed by execution.provider (hermes/devin);
   *  absent → launch errors PROVIDER_UNCONFIGURED, never a fake. */
  providers?: Record<string, ProviderAdapter> | null;
  /** S4 TaskEscrow lifecycle seam; absent → settlement routes 503. */
  escrow?: EscrowAdapter | null;
  /** S4 independent-verifier seam (O8); absent → VERIFIER_UNCONFIGURED. */
  verifier?: VerifierAdapter | null;
  /** S4 verdict signature seam (operator key); absent → unsigned. */
  verdictSigner?: VerdictSigner | null;
  /** S9/H5: GitHub logins whose status/check_run deliveries count as
   *  CI evidence. Unset ⇒ NO sender is trusted (fail-closed — a
   *  forged webhook can never green-light a snapshot). Prod resolves
   *  PD_CI_ALLOWLIST (comma-separated). */
  ciAllowlist?: readonly string[] | null;
  now?: () => number;
}

export const nowOf = (deps: ProcessDemoDeps) => (deps.now ?? Date.now)();

// ─── Ledger emit (canonical kinds × D-260-7 logical events) ───────
//
// Canonical payload schemas are per-kind and strict — we emit ONLY
// where the mapping is honest:
//   TASK_ASSIGNED        → work_offer  (taskRef, terms*)
//   AGENT_STARTED        → work_accept (offerRef = assignmentId)
//   EXECUTION_ACCEPTED   → verify      (outcome: pass)
//   EXECUTION_REJECTED   → verify      (outcome: fail)
// SUBMITTED deliberately does NOT emit `deliver` — that kind requires
// a real deliverableHash, which arrives with the GH evidence slice
// (S2 pins commit/PR hashes). REVIEW/HOLD/CANCELLED/typed failures are
// lifecycle, not economic facts — the execution row records them; the
// ledger timeline stays economic (D-260-7 lists no hold events).
export const emitOf = (
  deps: ProcessDemoDeps,
  exec: { id: string; taskId: string; agentId: string },
  seq: number,
  kind: string,
  payload: Record<string, unknown>,
  actor: string,
  amountUsdc?: string,
): void => {
  emitEconomicEvent(
    {
      source: PROCESS_DEMO_SOURCE,
      sourceId: exec.id,
      seq,
      kind,
      actor,
      counterparty: exec.agentId,
      at: isoFromMs(nowOf(deps)),
      payload,
      ...(amountUsdc !== undefined ? { amountUsdc } : {}),
    },
    deps.ledger ?? undefined,
  );
};

// ─── Platform integrity (D-260-9) ─────────────────────────────────

/** Registration must exist AND be active — 403 otherwise. */
export async function requireActiveRegistration(
  agentId: string,
  deps: ProcessDemoDeps,
): Promise<void> {
  const reg = deps.registrations
    ? await deps.registrations.get(agentId)
    : undefined;
  if (!reg || reg.status !== "active") {
    throw new ProcessDemoError(
      `agent ${agentId} is not a registered+active platform agent`,
      "AGENT_NOT_REGISTERED",
      403,
    );
  }
}

// ─── Agents ───────────────────────────────────────────────────────

/** Register a demo participant profile bound to an ACTIVE platform
 *  AgentRegistration (D-260-9 integrity — never a claim). */
export async function registerDemoAgent(
  input: AgentIdentity,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ProcessDemoAgentRow> {
  await requireActiveRegistration(input.agentId, deps);
  const wallet = input.payoutWallet.toLowerCase();
  const existing = await deps.stores.agents.getByAgentId(input.agentId);
  if (existing) {
    throw conflict(
      `agent ${input.agentId} already has a demo profile`,
      "AGENT_ALREADY_REGISTERED",
    );
  }
  const row = await deps.stores.agents.create({
    id: randomUUID(),
    agentId: input.agentId,
    provider: input.provider,
    runtime: input.runtime ?? null,
    githubIdentity: input.githubIdentity,
    payoutWallet: wallet,
    capabilities: input.capabilities ?? null,
    status: "active",
    payload: { registeredBy: operator },
  });
  if (!row) throw conflict(`agent ${input.agentId} already registered`);
  return row;
}

// ─── Tasks ────────────────────────────────────────────────────────

export async function createDemoTask(
  input: DemoTaskCreateInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<ProcessDemoTaskRow> {
  const row = await deps.stores.tasks.create({
    id: randomUUID(),
    projectId: input.projectId,
    title: input.title,
    spec: (input.spec ?? null) as JsonValue | null,
    status: "OPEN",
    createdBy: operator,
    createdAtMs: nowOf(deps),
    payload: (input.payload ?? {}) as JsonValue,
  });
  if (!row) throw conflict("task create failed: duplicate id");
  return row;
}

// ─── Task rollup ──────────────────────────────────────────────────

/**
 * Fold execution states into the task-level status:
 *   any HOLD*                 → HOLD
 *   any non-terminal          → IN_PROGRESS
 *   all CANCELLED             → CANCELLED
 *   any REJECTED              → REJECTED
 *   all ACCEPTED              → settlement rollup (S4):
 *     no obligations          → ACCEPTED
 *     all CONFIRMED           → SETTLED
 *     otherwise               → PARTIALLY_SETTLED (r2 — never PAID
 *                               on a single receipt)
 *   mixed terminal / failures → HOLD (operator reviews)
 */
export async function rollupTask(
  taskId: string,
  deps: ProcessDemoDeps,
): Promise<void> {
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) return;
  const execs = await deps.stores.executions.listByTask(taskId);
  if (execs.length === 0) return;

  let next: string;
  const states = execs.map((e) => e.state as ExecutionState);
  if (states.some((s) => s === "HOLD" || s === "HOLD_FOR_OPERATOR")) {
    next = "HOLD";
  } else if (states.some((s) => !TERMINAL_EXECUTION_STATES.has(s))) {
    next = "IN_PROGRESS";
  } else if (states.every((s) => s === "CANCELLED")) {
    next = "CANCELLED";
  } else if (states.some((s) => s === "REJECTED")) {
    next = "REJECTED";
  } else if (states.every((s) => s === "ACCEPTED")) {
    next = await settlementRollup(taskId, deps);
  } else {
    next = "HOLD";
  }
  if (task.status !== next) {
    await deps.stores.tasks.applyStatus(task.id, task.status, next);
  }
}

/** Task-level aggregate over obligation statuses — ACCEPTED when the
 *  task has no funded obligations (funding is a separate act). */
async function settlementRollup(
  taskId: string,
  deps: ProcessDemoDeps,
): Promise<string> {
  const obs = await deps.stores.obligations.listByTask(taskId);
  if (obs.length === 0) return "ACCEPTED";
  return obs.every((o) => o.status === "CONFIRMED")
    ? "SETTLED"
    : "PARTIALLY_SETTLED";
}

// ─── Reads (binding lookup — AC: available by execution_id) ───────

export async function getExecution(
  executionId: string,
  deps: ProcessDemoDeps,
): Promise<ProcessDemoExecutionRow | null> {
  return deps.stores.executions.getById(executionId);
}
