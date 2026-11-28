/**
 * EPIC-260 / SLICE-260-4 — settlement service (fund).
 *
 * The TaskEscrow lifecycle is the ONLY money path (D-260-12):
 * fundTask creates one obligation per payable participant
 * ((taskId,role) unique; jobRef deterministic → a retried deposit
 * hits the SAME chain slot) and deposits under the bound wallet
 * snapshot (D-260-11 — never re-derived). A pre-existing on-chain
 * hold is adopted only when poster+claimer+amount all match ours —
 * deposit() is permissionless (S8/C2 squat check).
 *
 * settleTask lives in settlement-settle.ts; reclaim + reconcile in
 * settlement-chain.ts.
 */
import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type { ProcessDemoObligationRow } from "@agentbadge/database";

import {
  obligationJobRef,
  taskCorrelationId,
  usdcToAtomic,
  type FundTaskInput,
} from "./settlement-contracts";
import {
  recordReceipt,
  requireEscrow,
  resolveFundingPlan,
} from "./settlement-chain";
import {
  badInput,
  conflict,
  notFound,
  rollupTask,
  type ProcessDemoDeps,
} from "./service";

// ─── Fund ─────────────────────────────────────────────────────────

/** S8/C2: a pre-existing on-chain hold is OURS only when poster,
 *  claimer and amount all match — deposit() is permissionless and
 *  jobRef is deterministic, so an adopted foreign hold either bricks
 *  settlement (OnlyPoster on approve) or releases to a squatter's
 *  claimer. Mismatch ⇒ INCONSISTENT + typed error, never adoption. */
async function assertOwnHold(
  o: ProcessDemoObligationRow,
  hold: { poster?: string; claimer?: string; amountAtomic?: string },
  deps: ProcessDemoDeps,
): Promise<void> {
  const poster = deps.escrow?.posterAddress?.() ?? null;
  const reasons: string[] = [];
  if (
    poster !== null &&
    hold.poster !== undefined &&
    hold.poster.toLowerCase() !== poster.toLowerCase()
  ) {
    reasons.push(`poster ${hold.poster} ≠ operator ${poster}`);
  }
  if (
    hold.claimer !== undefined &&
    hold.claimer.toLowerCase() !== o.recipientWallet.toLowerCase()
  ) {
    reasons.push(`claimer ${hold.claimer} ≠ bound ${o.recipientWallet}`);
  }
  if (
    hold.amountAtomic !== undefined &&
    hold.amountAtomic !== usdcToAtomic(o.amount).toString()
  ) {
    reasons.push(`amount ${hold.amountAtomic} ≠ ${usdcToAtomic(o.amount)}`);
  }
  if (reasons.length === 0) return;
  const cur = await deps.stores.obligations.getById(o.id);
  await deps.stores.obligations.applyPatch(o.id, cur!.status, {
    status: "INCONSISTENT",
  });
  throw conflict(
    `obligation ${o.id}: on-chain hold ${o.jobRef} is foreign — ${reasons.join("; ")}`,
    "ESCROW_FOREIGN_HOLD",
  );
}

export interface FundResult {
  taskId: string;
  obligations: ProcessDemoObligationRow[];
}

export async function fundTask(
  taskId: string,
  input: FundTaskInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<FundResult> {
  const escrow = requireEscrow(deps);
  const task = await deps.stores.tasks.getById(taskId);
  if (!task) throw notFound("task");
  const execs = await deps.stores.executions.listByTask(taskId);

  // Default the funding plan from the operative TaskEstimate
  // (D-260-15) — explicit obligations override it.
  const reqs = await resolveFundingPlan(taskId, input.obligations, deps);

  for (const req of reqs) {
    const jobRef = obligationJobRef(taskId, req.role);
    let o = await deps.stores.obligations.getByTaskRole(taskId, req.role);
    if (!o) {
      // S8/M6: the LATEST execution of the role — listByTask is
      // createdAtMs ASC, so `find` used to bind the oldest (possibly
      // dead) exec's wallet to the deposit slot. ACCEPTED execs are
      // exactly what funding pays — the settle condition gate and
      // reclaim lifecycle cover terminal rows.
      const exec = execs.filter((e) => e.role === req.role).at(-1);
      if (!exec) {
        throw badInput(
          `no ${req.role} execution on task ${taskId} — funding targets bound executions`,
        );
      }
      if (!exec.assignedWallet) {
        throw conflict(
          `execution ${exec.id} has no bound wallet — rebind first`,
          "OBLIGATION_NO_WALLET",
        );
      }
      o = await deps.stores.obligations.create({
        id: randomUUID(),
        taskId,
        correlationId: taskCorrelationId(taskId),
        executionId: exec.id,
        role: req.role,
        recipientWallet: exec.assignedWallet,
        amount: req.amount,
        currency: input.currency,
        condition:
          req.role === "coder" ? "FINAL_ACCEPTANCE" : "REVIEW_COMPLETED",
        status: "NOT_SETTLED",
        jobRef,
        payload: { fundedBy: operator } as JsonValue,
      });
      // A raced create returns null — adopt the winner's row.
      o ??= await deps.stores.obligations.getByTaskRole(taskId, req.role);
    } else if (o.amount !== req.amount || o.currency !== input.currency) {
      // Fund replay with DIFFERENT terms is an input error — the hold
      // slot is immutable once deposited.
      throw conflict(
        `obligation (${taskId},${req.role}) exists with ${o.amount} ${o.currency} — deposit slots are immutable`,
        "OBLIGATION_TERMS",
      );
    }
    if (!o) throw conflict(`obligation (${taskId},${req.role}) raced`);

    const hold = await escrow.hold(jobRef);
    if (hold.state === "none") {
      const { txHash } = await escrow.deposit({
        jobRef,
        claimer: o.recipientWallet,
        amountAtomic: usdcToAtomic(o.amount).toString(),
      });
      await recordReceipt(deps, o.id, "deposit", txHash);
      const cur = await deps.stores.obligations.getById(o.id);
      await deps.stores.obligations.applyPatch(o.id, cur!.status, {
        depositTxHash: txHash,
        escrowState: "held",
      });
    } else {
      // Resume path — the deposit landed before our row caught up;
      // the on-chain hold IS the fact (tx hash unknown, honestly) —
      // but only when it's OURS (S8/C2 squat check).
      await assertOwnHold(o, hold, deps);
      const cur = await deps.stores.obligations.getById(o.id);
      await deps.stores.obligations.applyPatch(o.id, cur!.status, {
        escrowState: hold.state,
      });
    }
  }
  await rollupTask(taskId, deps);
  return {
    taskId,
    obligations: await deps.stores.obligations.listByTask(taskId),
  };
}

