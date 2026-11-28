/**
 * EPIC-260 / SLICE-260-6 — timeline assembly for the public task
 * view. Every item is a ROW FACT (assignment/session/snapshot/
 * evidence/verdict/receipt/budget-event/state-entry) — never a
 * claim, never a synthesized status. `source` names the producing
 * system instead of a principal: operator ids never leak (O5).
 */
import type {
  ProcessDemoAssignmentRow,
  ProcessDemoBudgetEventRow,
  ProcessDemoEvidenceRow,
  ProcessDemoExecutionRow,
  ProcessDemoObligationRow,
  ProcessDemoSessionRow,
  ProcessDemoSnapshotRow,
  ProcessDemoVerdictRow,
} from "@agentbadge/database";

import type { ProcessDemoDeps } from "./service";
import type { DemoTimelineItem } from "./read-model-contracts";

/** S8/M11: stateReason is operator-facing text — provider session
 *  refs and URLs are internal plumbing, not public surface. Strip
 *  them at the projection boundary (the row keeps the verbatim). */
export function sanitizeStateReason(
  reason: string | null | undefined,
): string | null {
  if (!reason) return null;
  return reason
    .replace(/https?:\/\/\S+/g, "[url]")
    .replace(/\bsession\s+\S+/g, "session")
    .replace(/\bsessionRef=\S+/g, "sessionRef");
}

export interface TimelineSources {
  assignments: ProcessDemoAssignmentRow[];
  snapshots: ProcessDemoSnapshotRow[];
  verdicts: ProcessDemoVerdictRow[];
  obligations: ProcessDemoObligationRow[];
  budgetEvents: ProcessDemoBudgetEventRow[];
  perExec: {
    exec: ProcessDemoExecutionRow;
    evidence: ProcessDemoEvidenceRow[];
    sessions: ProcessDemoSessionRow[];
  }[];
}

export async function buildTimeline(
  src: TimelineSources,
  deps: ProcessDemoDeps,
): Promise<DemoTimelineItem[]> {
  const roleOf = (executionId: string) =>
    src.perExec.find((p) => p.exec.id === executionId)?.exec.role;
  const timeline: DemoTimelineItem[] = [];

  for (const a of src.assignments) {
    timeline.push({
      at: a.assignedAtMs,
      kind: "assigned",
      source: "operator",
      role: a.role,
      detail: { state: a.status },
    });
  }
  for (const s of src.snapshots) {
    timeline.push({
      at: s.submittedAtMs,
      kind: "submitted",
      source: "operator",
      role: roleOf(s.executionId),
      iteration: s.iteration,
      detail: {
        prNumber: s.prNumber,
        headSha: s.headSha,
        baseSha: s.baseSha,
      },
    });
  }
  for (const v of src.verdicts) {
    timeline.push({
      at: v.decidedAtMs,
      kind: "verdict",
      source: "system",
      iteration: v.iteration,
      detail: {
        decision: v.decision,
        reasonCodes: Array.isArray(v.reasonCodes)
          ? (v.reasonCodes as string[])
          : [],
      },
    });
  }
  for (const b of src.budgetEvents) {
    timeline.push({
      at: b.atMs,
      kind: "budget_signal",
      source: "system",
      role: roleOf(b.executionId),
      detail: {
        signalKind: b.kind,
        usedTokens: b.usedTokens,
        budgetTokens: b.budgetTokens,
      },
    });
  }
  for (const { exec, evidence, sessions } of src.perExec) {
    for (const s of sessions) {
      timeline.push({
        at: s.startedAtMs,
        kind: (s.payload as { reworkOf?: unknown })?.reworkOf
          ? "rework"
          : "launched",
        source: "agent",
        role: exec.role,
        iteration: s.iteration,
        detail: { state: s.status },
      });
    }
    for (const row of evidence) {
      const p = row.payload as {
        conclusion?: string;
        state?: string;
      } | null;
      timeline.push({
        at: row.occurredAtMs,
        kind: "evidence",
        source: "github",
        role: exec.role,
        detail: {
          eventKind: row.kind,
          ...(row.prNumber !== null && row.prNumber !== undefined
            ? { prNumber: row.prNumber }
            : {}),
          ...(row.commitSha ? { commitSha: row.commitSha } : {}),
          ...(row.actorLogin ? { actorLogin: row.actorLogin } : {}),
          ...(row.url ? { url: row.url } : {}),
          ...(p?.conclusion ?? p?.state
            ? { conclusion: p.conclusion ?? p.state }
            : {}),
        },
      });
    }
    if (exec.stateEnteredAtMs !== null) {
      timeline.push({
        at: exec.stateEnteredAtMs,
        kind: "state",
        source: "system",
        role: exec.role,
        detail: {
          state: exec.state,
          ...(exec.stateReason
            ? {
                stateReason:
                  sanitizeStateReason(exec.stateReason) ?? undefined,
              }
            : {}),
        },
      });
    }
  }
  for (const o of src.obligations) {
    const receipts = await deps.stores.receipts.listByObligation(o.id);
    for (const r of receipts) {
      timeline.push({
        at: r.checkedAtMs,
        kind:
          r.purpose === "release"
            ? "released"
            : r.purpose === "reclaim"
              ? "reclaimed"
              : "funded",
        source: "chain",
        role: o.role,
        detail: { txHash: r.txHash, amount: o.amount },
      });
    }
  }
  timeline.sort((a, b) => a.at - b.at);
  return timeline;
}
