/**
 * SLICE-245-9 R2 (EPIC-245): sweeper leg helpers — split from
 * sweeper.ts for the max-lines limit (same module). Money-row
 * detection for reconcile-aware recovery + the outcome tally.
 */
import type { JournalEntryView } from "./ports";
import type { DispatchOutcome } from "./dispatch";
import type { SweeperDeps, SweepResult } from "./sweeper";

const MONEY_PREFIXES: readonly string[] = ["supply-chain."];

/** Is the expired row a money step? Resolve pid → workflow → stepType
 *  (R2 H-2: recovery treats money rows as reconcile-suspect).
 *  Money prefixes are ADDITIVE (R3 H-4), and a read error is the
 *  CONSERVATIVE answer — "unknown → money" gets reconcile-safe
 *  recovery; "unknown → non-money" could double-commit (R3 M-6). */
export async function isMoneyRow(
  row: JournalEntryView,
  deps: SweeperDeps,
): Promise<boolean> {
  try {
    const instance = await deps.instances.get(row.processInstanceId);
    const wf = instance
      ? deps.resolveWorkflow(instance.workflowId, instance.version)
      : undefined;
    const stepType = wf?.steps.find((s) => s.stepId === row.stepId)?.stepType;
    if (stepType === undefined) return true; // unresolvable → conservative
    return [...MONEY_PREFIXES, ...(deps.moneyStepPrefixes ?? [])].some(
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
      res.deferred++;
      break;
    case "IN_FLIGHT":
      res.skipped++;
      break;
  }
}
