/**
 * EPIC-260 / SLICE-260-4 — acceptance factor resolution +
 * reviewer's assignment conclusion (split for the lint size cap).
 */
import type {
  ProcessDemoEvidenceRow,
  ProcessDemoExecutionRow,
} from "@agentbadge/database";

import type { ExecutionState } from "./contracts";
import { transitionExecution } from "./lifecycle";
import type { CiVerdict, ReviewerVerdict } from "./settlement-contracts";
import type { ProcessDemoDeps } from "./service";

/** Substantive review evidence on the snapshot's PR, authored by the
 *  reviewer's bound identity, ON the pinned revision — the review's
 *  commit_id (or the PR head it saw) must equal the pinned headSha.
 *  A review of an earlier iteration does not carry forward.
 *  S8/H3: the CODER's own bound identity never satisfies the reviewer
 *  factor — two agentIds can share one GH login, so identity-level
 *  exclusion (not just agentId-level) is what blocks self-review. */
export function resolveReviewerFactor(
  snapshot: { prNumber: number; headSha: string },
  prEvidence: ProcessDemoEvidenceRow[],
  reviewerGithubIdentity: string | null,
  coderGithubIdentity: string | null,
): { verdict: ReviewerVerdict; evidenceId: string | null } {
  if (!reviewerGithubIdentity) {
    return { verdict: "MISSING", evidenceId: null };
  }
  // Shared identity ⇒ every "review" is self-review — MISSING.
  if (
    coderGithubIdentity &&
    reviewerGithubIdentity.toLowerCase() === coderGithubIdentity.toLowerCase()
  ) {
    return { verdict: "MISSING", evidenceId: null };
  }
  const wanted = prEvidence.filter(
    (r) =>
      r.kind === "REVIEW_SUBMITTED" &&
      r.actorLogin?.toLowerCase() ===
        reviewerGithubIdentity.toLowerCase() &&
      r.actorLogin?.toLowerCase() !== coderGithubIdentity?.toLowerCase() &&
      (r.commitSha === snapshot.headSha ||
        (r.payload as { headSha?: string } | null)?.headSha ===
          snapshot.headSha),
  );
  const latest = wanted.at(-1);
  const state = String(
    (latest?.payload as { state?: string } | null)?.state ?? "",
  ).toLowerCase();
  if (state !== "approved" && state !== "changes_requested") {
    return { verdict: "MISSING", evidenceId: null };
  }
  return {
    verdict: state === "approved" ? "APPROVED" : "CHANGES_REQUESTED",
    evidenceId: latest!.id,
  };
}

/** S9/H5: a CI row counts only when its sender login is allowlisted —
 *  commit_sha binding is content-addressed, but ANY GitHub app can
 *  emit a signed webhook delivery; the allowlist is what separates
 *  "CI ran" from "someone posted a green check". Unset/empty ⇒
 *  nothing is trusted (fail-closed). */
export function ciSenderTrusted(
  row: ProcessDemoEvidenceRow,
  allowlist: readonly string[] | null | undefined,
): boolean {
  if (!allowlist || allowlist.length === 0) return false;
  const sender =
    row.actorLogin ??
    (row.payload as { senderLogin?: string } | null)?.senderLogin;
  if (!sender) return false;
  const s = sender.toLowerCase();
  return allowlist.some((login) => login.toLowerCase() === s);
}

/** CI verdict pinned to the snapshot's headSha — a green check on a
 *  DIFFERENT commit is MISSING, never carried over (the AC case).
 *  S9/H5: rows from non-allowlisted senders are MISSING too — the
 *  webhook signature proves origin, not that the sender IS the CI. */
export function resolveCiFactor(
  snapshot: { headSha: string },
  boundEvidence: ProcessDemoEvidenceRow[],
  ciAllowlist?: readonly string[] | null,
): { verdict: CiVerdict; evidenceId: string | null } {
  const wanted = boundEvidence.filter(
    (r) =>
      r.kind === "CI_COMPLETED" &&
      r.commitSha === snapshot.headSha &&
      ciSenderTrusted(r, ciAllowlist),
  );
  const latest = wanted.at(-1);
  if (!latest) return { verdict: "MISSING", evidenceId: null };
  const p = latest.payload as { conclusion?: string; state?: string };
  const ok = p.conclusion === "success" || p.state === "success";
  return { verdict: ok ? "PASSED" : "FAILED", evidenceId: latest.id };
}

/** The submitted review concludes the reviewer's assignment
 *  (D-260-12). Walk the reviewer exec through to ACCEPTED. */
export async function closeReviewerAssignment(
  exec: ProcessDemoExecutionRow,
  deps: ProcessDemoDeps,
  operator: string,
): Promise<void> {
  const execs = await deps.stores.executions.listByTask(exec.taskId);
  const reviewer = execs.find((e) => e.role === "reviewer");
  if (!reviewer) return;
  const path: Partial<Record<string, ExecutionState>> = {
    RUNNING: "SUBMITTED",
    SUBMITTED: "REVIEW",
    REVIEW: "ACCEPTED",
  };
  for (let cur = reviewer; ; ) {
    const to = path[cur.state];
    if (!to) return;
    cur = await transitionExecution(
      reviewer.id,
      to,
      deps,
      operator,
      "review assignment concluded by task verdict",
    );
  }
}
