/**
 * EPIC-260 / SLICE-260-2 — evidence binding resolution (split from
 * collector.ts for the 300-line cap).
 *
 * Trust order: `pd/<executionId>` branch marker verified against a
 * live execution → PR link (check_run inherits the bound PR's
 * execution) → commit_sha (a CI row on SHA X is evidence ABOUT that
 * commit — the sha is content-addressed, not claimable). Each
 * resolution records its `via` for the audit trail.
 */

import type { ProcessDemoStores } from "@agentbadge/database";

import type { NormalizedEvidence } from "./normalize";

export interface Binding {
  executionId?: string;
  taskId?: string;
  agentId?: string;
  githubIdentity?: string;
  via: "branch" | "pr_link" | "commit_sha";
}

export async function resolveBinding(
  row: NormalizedEvidence,
  stores: ProcessDemoStores,
): Promise<Binding | null> {
  const fromRow = async (bound: {
    executionId?: string | null;
    taskId?: string | null;
    agentId?: string | null;
  }) => {
    if (!bound.executionId) return null;
    const exec = await stores.executions.getById(bound.executionId);
    return {
      executionId: bound.executionId,
      taskId: bound.taskId ?? exec?.taskId,
      agentId: bound.agentId ?? exec?.agentId,
      githubIdentity: exec?.githubIdentity,
    };
  };
  if (row.claimedExecutionId) {
    const exec = await stores.executions.getById(row.claimedExecutionId);
    if (exec) {
      return {
        executionId: exec.id,
        taskId: exec.taskId,
        agentId: exec.agentId,
        githubIdentity: exec.githubIdentity,
        via: "branch",
      };
    }
    // Claimed marker without a live execution → fall through; the
    // claim stays recorded in row.fields.
  }
  const pr = row.prNumber ?? row.prNumberHint;
  if (pr !== undefined) {
    const bound = (await stores.evidence.listByPr(row.repositoryId, pr)).find(
      (r) => r.executionId !== null,
    );
    const b = bound ? await fromRow(bound) : null;
    if (b) return { ...b, via: "pr_link" };
  }
  if (row.commitSha) {
    const bound = (
      await stores.evidence.listByCommitSha(row.repositoryId, row.commitSha)
    ).find((r) => r.executionId !== null);
    const b = bound ? await fromRow(bound) : null;
    if (b) return { ...b, via: "commit_sha" };
  }
  return null;
}

/** actorMatch = actorLogin === bound githubIdentity — an
 *  accountability link, not authorship proof (D-260-6). */
export function actorMatchOf(
  row: NormalizedEvidence,
  binding: Binding | null,
): boolean | null {
  if (!binding || !row.actorLogin || !binding.githubIdentity) return null;
  return row.actorLogin.toLowerCase() === binding.githubIdentity.toLowerCase();
}
