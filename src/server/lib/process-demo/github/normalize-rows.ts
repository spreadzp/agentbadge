/**
 * EPIC-260 / SLICE-260-2 — per-event normalizers (split from
 * normalize.ts for the 300-line cap). Pure mapping GH envelope →
 * NormalizedEvidence rows; the dispatcher lives in normalize.ts.
 */

import { parseExecutionBranch } from "../evidence-contracts";
import type {
  CheckRunEvent,
  PullRequestEvent,
  PullRequestReviewEvent,
  PushEvent,
  StatusEvent,
} from "./envelope";
import type { NormalizedEvidence, NormalizeResult } from "./normalize";

export const isoMs = (
  iso: string | null | undefined,
  fallback: number,
): number => {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallback;
};

export function normalizePullRequest(
  e: PullRequestEvent,
  now: number,
): NormalizeResult {
  const pr = e.pull_request;
  if (!["opened", "reopened", "synchronize"].includes(e.action)) {
    return { rows: [], outcome: "ignored_unsupported" };
  }
  const headSha = pr.head.sha.toLowerCase();
  return {
    outcome: "recorded",
    rows: [
      {
        dedupeKey: `gh:${e.repository.id}:pr:${pr.number}:${e.action}:${headSha}`,
        kind: "PULL_REQUEST_OPENED",
        repositoryId: e.repository.id,
        prNumber: pr.number,
        commitSha: headSha,
        actorLogin: pr.user.login,
        url: pr.html_url,
        occurredAtMs: isoMs(pr.updated_at ?? pr.created_at, now),
        claimedExecutionId:
          parseExecutionBranch(pr.head.ref) ?? undefined,
        fields: {
          action: e.action,
          headRef: pr.head.ref,
          headSha,
          baseRef: pr.base.ref,
          baseSha: pr.base.sha.toLowerCase(),
          senderLogin: e.sender.login,
        },
      },
    ],
  };
}

export function normalizeReview(
  e: PullRequestReviewEvent,
  now: number,
): NormalizeResult {
  if (e.action !== "submitted") {
    return { rows: [], outcome: "ignored_unsupported" };
  }
  const pr = e.pull_request;
  return {
    outcome: "recorded",
    rows: [
      {
        dedupeKey: `gh:${e.repository.id}:review:${e.review.id}`,
        kind: "REVIEW_SUBMITTED",
        repositoryId: e.repository.id,
        prNumber: pr.number,
        commitSha: e.review.commit_id?.toLowerCase(),
        actorLogin: e.review.user.login,
        url: e.review.html_url,
        occurredAtMs: isoMs(e.review.submitted_at, now),
        claimedExecutionId:
          parseExecutionBranch(pr.head.ref) ?? undefined,
        prNumberHint: pr.number,
        fields: {
          state: e.review.state,
          reviewId: e.review.id,
          headSha: pr.head.sha.toLowerCase(),
          senderLogin: e.sender.login,
        },
      },
    ],
  };
}

export function normalizeCheckRun(
  e: CheckRunEvent,
  now: number,
): NormalizeResult {
  const cr = e.check_run;
  const kind = e.action === "created"
    ? "CI_STARTED"
    : e.action === "completed"
      ? "CI_COMPLETED"
      : null;
  if (!kind) return { rows: [], outcome: "ignored_unsupported" };
  return {
    outcome: "recorded",
    rows: [
      {
        dedupeKey: `gh:${e.repository.id}:checkrun:${cr.id}:${kind}`,
        kind,
        repositoryId: e.repository.id,
        commitSha: cr.head_sha.toLowerCase(),
        actorLogin: e.sender.login,
        url: cr.html_url ?? cr.details_url,
        occurredAtMs: isoMs(cr.started_at ?? cr.completed_at, now),
        prNumberHint: cr.pull_requests?.[0]?.number,
        fields: {
          checkRunId: cr.id,
          name: cr.name,
          status: cr.status,
          ...(cr.conclusion ? { conclusion: cr.conclusion } : {}),
          ...(cr.pull_requests?.length
            ? { prNumbers: cr.pull_requests.map((p) => p.number) }
            : {}),
          senderLogin: e.sender.login,
        },
      },
    ],
  };
}

export function normalizePush(e: PushEvent, now: number): NormalizeResult {
  const claimed = parseExecutionBranch(e.ref) ?? undefined;
  const commits = e.commits ?? [];
  const rows: NormalizedEvidence[] = commits.map((c) => ({
    dedupeKey: `gh:${e.repository.id}:commit:${c.id.toLowerCase()}`,
    kind: "COMMIT_CREATED",
    repositoryId: e.repository.id,
    commitSha: c.id.toLowerCase(),
    actorLogin: c.author?.username ?? e.sender.login,
    url: c.url,
    occurredAtMs: isoMs(c.timestamp, now),
    claimedExecutionId: claimed,
    fields: {
      ref: e.ref,
      headCommit: e.head_commit?.id.toLowerCase(),
      senderLogin: e.sender.login,
    },
  }));
  return { rows, outcome: "recorded" };
}

export function normalizeStatus(
  e: StatusEvent,
  now: number,
): NormalizeResult {
  const kind = e.state === "pending"
    ? "CI_STARTED"
    : e.state === "success" || e.state === "failure" || e.state === "error"
      ? "CI_COMPLETED"
      : null;
  if (!kind) return { rows: [], outcome: "ignored_unsupported" };
  const claimed = (e.branches ?? [])
    .map((b) => parseExecutionBranch(b.name))
    .find((x): x is string => x !== null);
  return {
    outcome: "recorded",
    rows: [
      {
        dedupeKey: `gh:${e.repository.id}:status:${e.id}`,
        kind,
        repositoryId: e.repository.id,
        commitSha: e.sha.toLowerCase(),
        actorLogin: e.sender.login,
        url: e.target_url ?? undefined,
        occurredAtMs: isoMs(e.created_at, now),
        claimedExecutionId: claimed ?? undefined,
        fields: {
          statusId: e.id,
          context: e.context,
          state: e.state,
          senderLogin: e.sender.login,
        },
      },
    ],
  };
}
