/**
 * EPIC-260 / SLICE-260-4 — three-factor acceptance (D-260-10/11/13).
 * `submitVerdict` judges the coder execution's LATEST pinned snapshot
 * — never a stale revision (D-260-8): bound REVIEW_SUBMITTED on the
 * snapshot's PR authored by the REVIEWER's bound GH identity; bound
 * CI_COMPLETED on the pinned head_sha (CI on any other SHA = MISSING
 * — verdicts never migrate commits); the independent-verifier seam
 * (O8) checks evidence consistency and signs — seam unreachable →
 * VERIFIER_UNAVAILABLE typed terminal. Decided verdicts transition
 * the execution and conclude the reviewer's assignment (D-260-12).
 */

import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoExecutionRow,
  ProcessDemoVerdictRow,
} from "@agentbadge/database";

import {
  closeReviewerAssignment,
  resolveCiFactor,
  resolveReviewerFactor,
} from "./acceptance-factors";
import { transitionExecution } from "./lifecycle";
import {
  decideAcceptance,
  type SubmitVerdictInput,
} from "./settlement-contracts";
import {
  badInput,
  conflict,
  notFound,
  nowOf,
  ProcessDemoError,
  type ProcessDemoDeps,
} from "./service";

export interface VerdictResult {
  verdict: ProcessDemoVerdictRow;
  execution: ProcessDemoExecutionRow;
  replayed: boolean;
}

export async function submitVerdict(
  executionId: string,
  input: SubmitVerdictInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<VerdictResult> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  if (exec.role !== "coder") {
    throw badInput(
      `verdicts decide coder executions — ${exec.id} is role ${exec.role}`,
    );
  }
  const snapshot = (
    await deps.stores.snapshots.listByExecution(executionId)
  ).at(-1);
  if (!snapshot) {
    throw conflict(
      `execution ${executionId} has no pinned snapshot — nothing to verify`,
      "VERDICT_NO_SNAPSHOT",
    );
  }

  // Replay guard FIRST: a decided verdict on this snapshot is
  // terminal — a keyed resubmit replays idempotently even after the
  // execution moved on; a bare re-attempt is an immutability breach
  // (D-260-8).
  const prior = await deps.stores.verdicts.latestDecidedBySnapshot(
    snapshot.id,
  );
  if (prior) {
    if (input.idempotencyKey) {
      return { verdict: prior, execution: exec, replayed: true };
    }
    throw conflict(
      `snapshot ${snapshot.id} already has a ${prior.decision} verdict — verdicts never rewrite`,
      "VERDICT_IMMUTABLE",
    );
  }
  if (exec.state !== "REVIEW" && exec.state !== "HOLD") {
    throw conflict(
      `execution ${executionId} is ${exec.state} — verdicts land in REVIEW (or HOLD for re-verdict)`,
      "VERDICT_STATE",
    );
  }

  const taskExecs = await deps.stores.executions.listByTask(exec.taskId);
  const reviewer = taskExecs.find((e) => e.role === "reviewer");
  const prEvidence = await deps.stores.evidence.listByPr(
    Number(snapshot.repositoryId),
    snapshot.prNumber,
  );
  const bound = await deps.stores.evidence.listByExecution(executionId);
  const reviewerFactor = resolveReviewerFactor(
    { prNumber: snapshot.prNumber, headSha: snapshot.headSha },
    prEvidence,
    reviewer?.githubIdentity ?? null,
    exec.githubIdentity ?? null,
  );
  const ciFactor = resolveCiFactor(
    { headSha: snapshot.headSha },
    bound,
    deps.ciAllowlist,
  );

  // Independent verifier (O8): unreachable seam → typed terminal.
  const verifier = deps.verifier;
  if (!verifier) {
    throw new ProcessDemoError(
      "no verifier adapter — configure deps.verifier",
      "VERIFIER_UNCONFIGURED",
      503,
    );
  }
  let check;
  try {
    check = await verifier.verify({
      taskId: exec.taskId,
      executionId,
      snapshotId: snapshot.id,
      iteration: snapshot.iteration,
      repositoryId: Number(snapshot.repositoryId),
      prNumber: snapshot.prNumber,
      headSha: snapshot.headSha,
      reviewerVerdict: reviewerFactor.verdict,
      reviewerEvidenceId: reviewerFactor.evidenceId,
      ciVerdict: ciFactor.verdict,
      ciEvidenceId: ciFactor.evidenceId,
      evidenceIds: bound.map((r) => r.id),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await transitionExecution(
      executionId,
      "VERIFIER_UNAVAILABLE",
      deps,
      operator,
      `verifier seam failed: ${msg}`,
    );
    throw conflict(`verifier unavailable: ${msg}`, "VERIFIER_UNAVAILABLE");
  }

  const verifierAssignment = await deps.stores.assignments.findActive(
    exec.taskId,
    "verifier",
  );
  const { decision, reasonCodes } = decideAcceptance(
    reviewerFactor.verdict,
    ciFactor.verdict,
    check.outcome,
  );

  // Signed verdict (O8): the verifier's own signature wins; absent
  // one, the operator's signer seam countersigns the canonical body —
  // absent that, the verdict is recorded honestly unsigned.
  let signature = check.signature ?? null;
  let signer = check.signer ?? null;
  if (!signature && deps.verdictSigner) {
    signature = await deps.verdictSigner.sign(
      JSON.stringify({
        taskId: exec.taskId,
        executionId,
        snapshotId: snapshot.id,
        iteration: snapshot.iteration,
        headSha: snapshot.headSha,
        reviewerVerdict: reviewerFactor.verdict,
        reviewerEvidenceId: reviewerFactor.evidenceId,
        ciVerdict: ciFactor.verdict,
        ciEvidenceId: ciFactor.evidenceId,
        verifierOutcome: check.outcome,
        decision,
        reasonCodes,
      }),
    );
    signer = deps.verdictSigner.address;
  }

  const verdict = await deps.stores.verdicts.create({
    id: randomUUID(),
    taskId: exec.taskId,
    executionId,
    snapshotId: snapshot.id,
    iteration: snapshot.iteration,
    verifierAssignmentId: verifierAssignment?.id ?? null,
    verifierAgentId: verifierAssignment?.agentId ?? null,
    reviewerVerdict: reviewerFactor.verdict,
    reviewerEvidenceId: reviewerFactor.evidenceId,
    ciVerdict: ciFactor.verdict,
    ciEvidenceId: ciFactor.evidenceId,
    verifierOutcome: check.outcome,
    decision,
    reasonCodes: reasonCodes as unknown as JsonValue,
    signature,
    signer,
    decidedBy: operator,
    decidedAtMs: nowOf(deps),
    payload: { notes: input.notes ?? null } as JsonValue,
  });
  if (!verdict) throw conflict("verdict create raced a dedupe key");

  // Verdict → state. HOLD-parked execs resume through REVIEW first
  // (HOLD→ACCEPTED is not a legal edge).
  let row = exec;
  if (decision === "HOLD") {
    if (exec.state !== "HOLD") {
      row = await transitionExecution(
        executionId,
        "HOLD",
        deps,
        operator,
        `verdict HOLD: ${reasonCodes.join(",")}`,
      );
    }
  } else {
    if (exec.state === "HOLD") {
      await transitionExecution(
        executionId,
        "REVIEW",
        deps,
        operator,
        "re-verdict from HOLD",
      );
    }
    row = await transitionExecution(
      executionId,
      decision,
      deps,
      operator,
      `verdict ${decision} on snapshot #${snapshot.iteration}`,
    );
  }
  // A substantive reviewer verdict concludes the reviewer's
  // assignment (D-260-12) — approve OR changes-requested is
  // completed review work even when the task itself holds.
  if (reviewerFactor.verdict !== "MISSING") {
    await closeReviewerAssignment(exec, deps, operator);
  }
  return { verdict, execution: row, replayed: false };
}
