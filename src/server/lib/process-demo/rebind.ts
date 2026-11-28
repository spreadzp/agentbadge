/**
 * EPIC-260 / SLICE-260-1 — audited payout-recipient rebind (D-260-20.2).
 *
 * The ONLY path that changes `assignedWallet` once an execution
 * binding exists. Order matters:
 *   1. AdminAction audit row is appended FIRST (audit before effect —
 *      the D-226-3 pattern; a failed append aborts the rebind);
 *   2. the CAS rebind then lands stamped with that audit id
 *      (`recipientChangeAuditId` on the row).
 *
 * Terminal executions refuse — a settled/closed binding's recipient
 * is history, not mutable state.
 */

import { randomUUID } from "node:crypto";
import type { ProcessDemoExecutionRow } from "@agentbadge/database";
import { TERMINAL_EXECUTION_STATES, type ExecutionState } from "./contracts";
import {
  badInput,
  conflict,
  notFound,
  nowOf,
  ProcessDemoError,
  type ProcessDemoDeps,
} from "./service";

export async function rebindPayoutRecipient(
  executionId: string,
  newWallet: string,
  reason: string,
  deps: ProcessDemoDeps,
  operator: string,
  principalId?: string | null,
): Promise<ProcessDemoExecutionRow> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  if (TERMINAL_EXECUTION_STATES.has(exec.state as ExecutionState)) {
    throw conflict(
      `execution ${executionId} is ${exec.state} — recipient is sealed`,
      "RECIPIENT_SEALED",
    );
  }
  // S8/M9: an escrow obligation already snapshot the recipient into
  // the on-chain claimer slot — a rebind now would diverge the ledger
  // binding from the chain binding.
  const funded = await deps.stores.obligations.getByTaskRole(
    exec.taskId,
    exec.role,
  );
  if (funded) {
    throw conflict(
      `execution ${executionId} is funded (obligation ${funded.id}) — recipient is sealed by the escrow slot`,
      "RECIPIENT_SEALED",
    );
  }
  const wallet = newWallet.toLowerCase();
  if (wallet === exec.assignedWallet.toLowerCase()) {
    throw badInput("newWallet equals current recipient");
  }
  if (!deps.finops) {
    throw new ProcessDemoError(
      "audit surface unavailable — rebind refused (fail closed)",
      "INVALID_STATE",
      503,
    );
  }
  // Audit BEFORE effect (D-226-3): the row proves the procedure ran.
  const audit = await deps.finops.adminActions.append({
    id: randomUUID(),
    action: "REBIND_RECIPIENT",
    subjectType: "process_demo_execution",
    subjectId: executionId,
    operator,
    principalId: principalId ?? null,
    evidence: {
      taskId: exec.taskId,
      agentId: exec.agentId,
      from: exec.assignedWallet,
      to: wallet,
      reason,
      state: exec.state,
    },
    createdAtMs: nowOf(deps),
  });
  if (!audit) throw conflict("audit append raced — retry the rebind");
  const row = await deps.stores.executions.rebindRecipient(
    executionId,
    exec.assignedWallet,
    wallet,
    audit.id,
  );
  if (!row) {
    throw conflict(
      `recipient changed concurrently — re-read and retry (audit ${audit.id})`,
    );
  }
  return row;
}
