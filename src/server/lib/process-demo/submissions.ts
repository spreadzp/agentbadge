/**
 * EPIC-260 / SLICE-260-2 — immutable submission snapshots (D-260-8).
 *
 * The submit path pins {task, execution, iteration, pr, head, base,
 * ts} — but only what the COLLECTOR has already seen: the submitted
 * head_sha must equal the latest collected PULL_REQUEST_OPENED
 * evidence for (repo, pr). GitHub artifacts are the source of truth
 * about the result (D-260-7); a submit that claims a SHA we never
 * observed is `SUBMISSION_UNVERIFIED`, not a snapshot.
 *
 * Effects (one atomic section):
 *   snapshot insert — dedupe (executionId, headSha) makes the same
 *     SHA an idempotent replay, never a new revision;
 *   retro-bind — unbound evidence rows for (repo, pr) fill their
 *     execution/task/agent binding + actorMatch recompute;
 *   RUNNING→SUBMITTED transition — through the state machine (CAS);
 *   `deliver` emit — deliverableHash = sha256("gh-commit:<repo>:<sha>")
 *     (hex32 — the canonical kind demands it; the real SHA lives on
 *     the snapshot + evidence rows), seq = snapshotSeq(iteration).
 */

import { createHash, randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/target/codec-types";
import type {
  ProcessDemoExecutionRow,
  ProcessDemoSnapshotRow,
} from "@agentbadge/database";

import {
  snapshotSeq,
  type SubmissionCreateInput,
} from "./evidence-contracts";
import { transitionExecution } from "./lifecycle";
import {
  badInput,
  conflict,
  emitOf,
  notFound,
  nowOf,
  type ProcessDemoDeps,
} from "./service";

/** hex32 deliverableHash bound to the pinned commit (D-260-8): the
 *  canonical `deliver` kind requires 0x+64hex, GH gives sha1 — the
 *  deterministic derivation keeps replay honest (`ev:` key
 *  recomputes identically). */
export function deliverableHashOf(
  repositoryId: number,
  headSha: string,
): string {
  return `0x${createHash("sha256").update(`gh-commit:${repositoryId}:${headSha}`, "utf8").digest("hex")}`;
}

export interface SubmissionResult {
  snapshot: ProcessDemoSnapshotRow;
  execution: ProcessDemoExecutionRow;
  /** true when the (executionId, headSha) pair already existed —
   *  the same-SHA re-submit returns the pinned row, never a second
   *  revision (D-260-8). */
  replayed: boolean;
  /** evidence rows retro-bound to this execution at pin time. */
  bound: number;
}

const shaOf = (row: {
  commitSha?: string | null;
  payload: unknown;
}): string | null => {
  const p = row.payload as { headSha?: string } | null;
  return p?.headSha ?? row.commitSha ?? null;
};

export async function pinSubmissionSnapshot(
  executionId: string,
  input: SubmissionCreateInput,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<SubmissionResult> {
  const exec = await deps.stores.executions.getById(executionId);
  if (!exec) throw notFound("execution");
  if (exec.state !== "RUNNING" && exec.state !== "SUBMITTED") {
    throw conflict(
      `execution ${executionId} is ${exec.state} — submissions pin while RUNNING/SUBMITTED`,
      "SUBMISSION_STATE",
    );
  }
  const headSha = input.headSha.toLowerCase();
  const baseSha = input.baseSha.toLowerCase();

  // Repo resolution: explicit input → task spec → the single active
  // allowlist entry. Arbitrary repos can never be pinned.
  let repositoryId = input.repositoryId ?? null;
  if (repositoryId === null) {
    const task = await deps.stores.tasks.getById(exec.taskId);
    const spec = task?.spec as { repositoryId?: number } | null;
    if (typeof spec?.repositoryId === "number") {
      repositoryId = spec.repositoryId;
    } else {
      const active = await deps.stores.repositories.list({
        status: "active",
      });
      if (active.length === 1) repositoryId = active[0]!.repositoryId;
    }
  }
  if (repositoryId === null) {
    throw badInput(
      "repositoryId required — not in body, task spec, or a single active allowlist entry",
    );
  }
  const repo = await deps.stores.repositories.getByRepositoryId(
    repositoryId,
  );
  if (!repo || repo.status !== "active") {
    throw conflict(
      `repository ${repositoryId} is not in the demo allowlist`,
      "REPO_NOT_ALLOWED",
    );
  }

  // Collector-seen check (D-260-7): the pinned head must equal the
  // latest observed PR head — no trusting the submit claim itself.
  // S8/M8: and the latest row must not be bound to a DIFFERENT
  // execution — pinning another exec's PR is a cross-exec claim,
  // not a submission.
  const prEvidence = await deps.stores.evidence.listByPr(
    repositoryId,
    input.prNumber,
    { kind: "PULL_REQUEST_OPENED" },
  );
  const latestRow = prEvidence.at(-1);
  if (
    latestRow?.executionId &&
    latestRow.executionId !== executionId
  ) {
    throw conflict(
      `PR #${input.prNumber} is already bound to execution ${latestRow.executionId} — cannot pin it to ${executionId}`,
      "SUBMISSION_FOREIGN_PR",
    );
  }
  const latestHead = latestRow ? shaOf(latestRow) : null;
  if (latestHead === null || latestHead.toLowerCase() !== headSha) {
    throw conflict(
      `submission claims head ${headSha} but collector last saw ${latestHead ?? "nothing"} for PR #${input.prNumber}`,
      "SUBMISSION_UNVERIFIED",
    );
  }

  // Idempotent replay: same (executionId, headSha) → pinned row.
  const existing = await deps.stores.snapshots.getByExecutionHeadSha(
    executionId,
    headSha,
  );
  if (existing) {
    return { snapshot: existing, execution: exec, replayed: true, bound: 0 };
  }

  const iteration =
    (await deps.stores.snapshots.listByExecution(executionId)).length + 1;

  // S9/M12: the deliver-emit fires AFTER commit — inside the atomic a
  // rollback would leave a phantom ledger row.
  const result = await deps.stores.atomic(async (s) => {
    const snapshot = await s.snapshots.create({
      id: randomUUID(),
      taskId: exec.taskId,
      executionId,
      iteration,
      repositoryId,
      prNumber: input.prNumber,
      headSha,
      baseSha,
      submittedAtMs: nowOf(deps),
      recordedBy: operator,
      payload: (input.payload ?? {}) as JsonValue,
    });
    if (!snapshot) {
      // Raced on (executionId,iteration) or (executionId,headSha) —
      // resolve to whichever row won; same-sha → replay semantics.
      const winner =
        (await s.snapshots.getByExecutionHeadSha(executionId, headSha)) ??
        (await s.snapshots.listByExecution(executionId)).at(-1);
      if (!winner) throw conflict("snapshot create raced a dedupe key");
      return {
        snapshot: winner,
        execution: exec,
        replayed: true,
        bound: 0,
      };
    }

    // Retro-bind: unbound PR evidence fills its execution link now
    // that the snapshot pins the pairing. Bound rows never re-point.
    const bound = await s.evidence.bindToExecution(
      repositoryId,
      input.prNumber,
      {
        executionId,
        taskId: exec.taskId,
        agentId: exec.agentId,
        githubIdentity: exec.githubIdentity,
        snapshotId: snapshot.id,
      },
    );

    // State machine: pin ⇒ SUBMITTED (CAS — a concurrent move wins).
    let execution = exec;
    if (exec.state === "RUNNING") {
      execution = await transitionExecution(
        executionId,
        "SUBMITTED",
        { ...deps, stores: s },
        operator,
        `submission snapshot #${iteration} pinned (PR #${input.prNumber} @ ${headSha.slice(0, 8)})`,
      );
    }

    return {
      snapshot,
      execution,
      replayed: false,
      bound: bound.length,
    };
  });
  if (!result.replayed) {
    emitOf(
      deps,
      exec,
      snapshotSeq(iteration),
      "deliver",
      {
        taskRef: exec.taskId,
        deliverableHash: deliverableHashOf(repositoryId, headSha),
        attempt: iteration,
        evidenceRefs: [
          `gh:${repositoryId}:pr:${input.prNumber}`,
          result.snapshot.id,
          ...(repo.fullName ? [`https://github.com/${repo.fullName}/pull/${input.prNumber}`] : []),
        ],
      },
      operator,
    );
  }
  return result;
}
