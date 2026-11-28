/**
 * EPIC-260 / SLICE-260-3 — deadline sweep: typed failure terminals
 * from a per-state timeout policy (D-260-13 — a hung agent is a
 * failure STATE, never a silent wait).
 *
 * Anchors on `stateEnteredAtMs` (stamped by every transition).
 * Provider status is refreshed via adapter.poll before judging a
 * RUNNING execution — an unreachable provider is transient and the
 * execution is SKIPPED, never penalized for provider downtime.
 *
 * Judgment order per state:
 *   ASSIGNED + launchMs            → AGENT_NOT_STARTED
 *   RUNNING  + session failed      → AGENT_STALLED
 *   RUNNING  + workMs elapsed      → AGENT_STALLED
 *   RUNNING  + provider claims completed, collector saw no bound
 *     artifact, grace elapsed      → SUBMISSION_MISSING
 *   REVIEW   + bound CI_STARTED without CI_COMPLETED + ciMs
 *                                  → CI_STALLED
 *   REVIEW   + reviewMs            → REVIEW_INCOMPLETE
 * (SUBMITTED awaits the review dispatch — operator-driven in v1;
 * VERIFIER_UNAVAILABLE lands with S4's verifier path.)
 */

import type {
  ProcessDemoExecutionRow,
  ProcessDemoSessionRow,
} from "@agentbadge/database";

import { ciSenderTrusted } from "./acceptance-factors";
import { transitionExecution } from "./lifecycle";
import {
  DEFAULT_TIMEOUTS,
  type OrchestrationTimeouts,
  type ProviderAdapter,
} from "./orchestrate-contracts";
import { detectSubmission } from "./orchestrate";
import {
  nowOf,
  type ProcessDemoDeps,
} from "./service";

const SWEEP_STATES = ["ASSIGNED", "RUNNING", "SUBMITTED", "REVIEW"] as const;

export interface SweepAction {
  executionId: string;
  from: string;
  /** terminal state applied, or `skipped:<why>`. */
  to: string;
  reason?: string;
}

export interface SweepResult {
  evaluated: number;
  actions: SweepAction[];
}

const elapsed = (exec: ProcessDemoExecutionRow, now: number) =>
  now - (exec.stateEnteredAtMs ?? exec.createdAtMs);

/** Refresh the session's provider-reported status; null = provider
 *  unreachable (transient — the caller skips, never fails on it). */
async function refreshSession(
  adapter: ProviderAdapter | null,
  session: ProcessDemoSessionRow | null,
  deps: ProcessDemoDeps,
): Promise<ProcessDemoSessionRow | null> {
  if (!adapter || !session) return session;
  if (
    session.status === "completed" ||
    session.status === "failed" ||
    session.status === "cancelled"
  ) {
    return session; // terminal session status — nothing to refresh
  }
  let poll;
  try {
    poll = await adapter.poll(session.sessionRef);
  } catch {
    return null;
  }
  const terminal = poll.status === "completed" || poll.status === "failed";
  const row = await deps.stores.sessions.applyStatus(
    session.id,
    session.status,
    poll.status,
    terminal ? { endedAtMs: nowOf(deps) } : undefined,
  );
  return row ?? session;
}

async function judgeRunning(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
  t: OrchestrationTimeouts,
  operator: string,
  now: number,
): Promise<SweepAction> {
  const skip = (why: string): SweepAction => ({
    executionId: exec.id,
    from: "RUNNING",
    to: `skipped:${why}`,
  });
  const adapter = deps.providers?.[exec.provider] ?? null;
  const latest = await deps.stores.sessions.latestByExecution(exec.id);
  const session = await refreshSession(adapter, latest, deps);
  if (session === null) return skip("provider_unreachable");
  if (!session) {
    // RUNNING with no session row — launch raced/crashed; the work
    // window still applies from state entry.
    if (elapsed(exec, now) > t.workMs) {
      const to = "AGENT_STALLED" as const;
      await transitionExecution(exec.id, to, deps, operator,
        "RUNNING with no session past work deadline");
      return { executionId: exec.id, from: "RUNNING", to };
    }
    return skip("within_window");
  }
  if (session.status === "failed") {
    const to = "AGENT_STALLED" as const;
    await transitionExecution(exec.id, to, deps, operator,
      `provider "${session.provider}" reported session failure`);
    return { executionId: exec.id, from: "RUNNING", to };
  }
  if (session.status === "completed") {
    // Agent-reported ≠ fact (D-260-20.4): the provider claims done —
    // the collector decides whether the artifact exists.
    const detected = await detectSubmission(exec, deps);
    if (detected) return skip("artifact_bound");
    const completedFor =
      now - (session.endedAtMs ?? session.startedAtMs);
    if (completedFor > t.submissionGraceMs) {
      const to = "SUBMISSION_MISSING" as const;
      await transitionExecution(exec.id, to, deps, operator,
        "provider claims completion; collector bound no artifact");
      return { executionId: exec.id, from: "RUNNING", to };
    }
    return skip("submission_grace");
  }
  if (elapsed(exec, now) > t.workMs) {
    const to = "AGENT_STALLED" as const;
    await transitionExecution(exec.id, to, deps, operator,
      `session ${session.sessionRef} still ${session.status} past work deadline`);
    return { executionId: exec.id, from: "RUNNING", to };
  }
  return skip("within_window");
}

async function judgeReview(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
  t: OrchestrationTimeouts,
  operator: string,
  now: number,
): Promise<SweepAction> {
  const skip = (why: string): SweepAction => ({
    executionId: exec.id,
    from: "REVIEW",
    to: `skipped:${why}`,
  });
  // CI health first — a wedged pipeline is the more specific failure.
  // S9/H5: only allowlisted senders count — a forged CI_STARTED
  // cannot park an execution in CI_STALLED.
  const ciStarted = (
    await deps.stores.evidence.listByExecution(exec.id, {
      kind: "CI_STARTED",
    })
  ).filter((r) => ciSenderTrusted(r, deps.ciAllowlist));
  if (ciStarted.length > 0) {
    const ciDone = (
      await deps.stores.evidence.listByExecution(exec.id, {
        kind: "CI_COMPLETED",
      })
    ).filter((r) => ciSenderTrusted(r, deps.ciAllowlist));
    if (ciDone.length === 0 && elapsed(exec, now) > t.ciMs) {
      const to = "CI_STALLED" as const;
      await transitionExecution(exec.id, to, deps, operator,
        "CI_STARTED bound but CI_COMPLETED never arrived");
      return { executionId: exec.id, from: "REVIEW", to };
    }
  }
  if (elapsed(exec, now) > t.reviewMs) {
    const to = "REVIEW_INCOMPLETE" as const;
    await transitionExecution(exec.id, to, deps, operator,
      "review deadline elapsed without a verdict");
    return { executionId: exec.id, from: "REVIEW", to };
  }
  return skip("within_window");
}

export async function sweepExecutions(
  deps: ProcessDemoDeps,
  operator: string,
  timeouts?: Partial<OrchestrationTimeouts>,
): Promise<SweepResult> {
  const t: OrchestrationTimeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const now = nowOf(deps);
  const execs = await deps.stores.executions.listByStates(SWEEP_STATES);
  const actions: SweepAction[] = [];
  for (const exec of execs) {
    if (exec.state === "ASSIGNED") {
      if (elapsed(exec, now) > t.launchMs) {
        const to = "AGENT_NOT_STARTED" as const;
        await transitionExecution(exec.id, to, deps, operator,
          "launch window elapsed without a launch call");
        actions.push({ executionId: exec.id, from: "ASSIGNED", to });
      } else {
        actions.push({
          executionId: exec.id,
          from: "ASSIGNED",
          to: "skipped:within_window",
        });
      }
      continue;
    }
    if (exec.state === "RUNNING") {
      actions.push(await judgeRunning(exec, deps, t, operator, now));
      continue;
    }
    if (exec.state === "REVIEW") {
      actions.push(await judgeReview(exec, deps, t, operator, now));
      continue;
    }
    // SUBMITTED — awaiting review dispatch (operator-driven in v1).
    actions.push({
      executionId: exec.id,
      from: exec.state,
      to: "skipped:awaiting_review",
    });
  }
  return { evaluated: execs.length, actions };
}
