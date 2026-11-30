/**
 * SLICE-245-9 R2 (EPIC-245): sweeper leg helpers — split from
 * sweeper.ts for the max-lines limit (same module). Money-row
 * detection for reconcile-aware recovery + the outcome tally.
 */
import { DEFAULT_MONEY_STEP_PREFIXES } from "./checks-legs";
import {
  initCommandId,
  type ProcessInitPayload,
} from "./instance-project";
import type { JournalEntryView } from "./ports";
import type { DispatchOutcome } from "./dispatch";
import type { SweeperDeps, SweepResult } from "./sweeper";

/** Is the expired row a money step? Resolve pid → workflow → stepType
 *  (R2 H-2: recovery treats money rows as reconcile-suspect).
 *  Money prefixes are ADDITIVE (R3 H-4), and a read error is the
 *  CONSERVATIVE answer — "unknown → money" gets reconcile-safe
 *  recovery; "unknown → non-money" could double-commit (R3 M-6).
 *
 *  R5 M-10: the lookup is a POINT read of the deterministic init row
 *  (`init:<pid>` carries {workflowId, version}) — instances.get
 *  materializes the whole instance (a bounded history scan) per
 *  expired row, which made a flooded lease table O(rows × history). */
export async function isMoneyRow(
  row: JournalEntryView,
  deps: SweeperDeps,
): Promise<boolean> {
  try {
    const init = await deps.journal.getByCommandId(
      initCommandId(row.processInstanceId),
    );
    const payload = init?.payload as ProcessInitPayload | undefined;
    let wf;
    if (
      typeof payload?.workflowId === "string" &&
      typeof payload?.version === "string"
    ) {
      wf = deps.resolveWorkflow(payload.workflowId, payload.version);
    } else {
      // No init row (anomalous pid / seed-style rows) — fall back to
      // the instance projection; the point lookup is the fast path,
      // not a reason to guess.
      const instance = await deps.instances.get(row.processInstanceId);
      wf = instance
        ? deps.resolveWorkflow(instance.workflowId, instance.version)
        : undefined;
    }
    const stepType = wf?.steps.find((s) => s.stepId === row.stepId)?.stepType;
    if (stepType === undefined) return true; // unresolvable → conservative
    return [...DEFAULT_MONEY_STEP_PREFIXES, ...(deps.moneyStepPrefixes ?? [])].some(
      (p) => stepType.startsWith(p),
    );
  } catch {
    return true; // unknown → money-safe recovery semantics
  }
}

export function tally(out: DispatchOutcome, res: SweepResult): void {
  switch (out.status) {
    case "DONE":
    case "FAILED":
    case "DENIED":
      res.dispatched++;
      break;
    case "PENDING":
    case "AWAITING_APPROVAL":
    case "DEFERRED":
      res.deferred++;
      break;
    case "IN_FLIGHT":
      res.skipped++;
      break;
  }
}
