/**
 * EPIC-260 / SLICE-260-2 — GH envelope → normalized evidence rows.
 *
 * Pure mapping (no store access): produces the deterministic
 * dedupeKey per logical fact plus the binding HINTS the collector
 * resolves — `claimedExecutionId` from the `pd/<executionId>`
 * branch convention and `prNumberHint` from check_run↔PR links.
 * Binding itself lives in collector.ts (it verifies the claimed
 * execution exists and recomputes actorMatch against the bound
 * githubIdentity).
 *
 * Only structural fields are extracted — no title/body/message/
 * comment text ever reaches the evidence payload (D-260-20.4).
 */

import { z } from "zod";
import type { GhEvidenceKind } from "../evidence-contracts";
import {
  checkRunEventSchema,
  pingEventSchema,
  pullRequestEventSchema,
  pullRequestReviewEventSchema,
  pushEventSchema,
  statusEventSchema,
} from "./envelope";
import {
  normalizeCheckRun,
  normalizePullRequest,
  normalizePush,
  normalizeReview,
  normalizeStatus,
} from "./normalize-rows";

export interface NormalizedEvidence {
  dedupeKey: string;
  kind: GhEvidenceKind;
  repositoryId: number;
  prNumber?: number;
  commitSha?: string;
  actorLogin?: string;
  url?: string;
  occurredAtMs: number;
  /** `pd/<executionId>` branch marker — unverified claim. */
  claimedExecutionId?: string;
  /** PR hint for rows that cannot carry a branch marker
   *  (check_run) — resolved via already-bound PR evidence. */
  prNumberHint?: number;
  /** Bounded normalized fields — the row payload. */
  fields: Record<string, unknown>;
}

export interface NormalizeResult {
  /** parsed rows; empty for ping/unsupported actions. */
  rows: NormalizedEvidence[];
  /** recorded|ignored_unsupported|error — delivery outcome hint. */
  outcome: "recorded" | "ignored_unsupported" | "error";
  error?: string;
}

/** Cheap action probe — unsupported actions answer
 *  `ignored_unsupported` BEFORE the full envelope parse, so a GH
 *  action we don't model (or a body shaped differently for it)
 *  never surfaces as a parse error. */
const actionProbe = z.object({ action: z.string().max(64) }).passthrough();

const SUPPORTED_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  pull_request: new Set(["opened", "reopened", "synchronize"]),
  pull_request_review: new Set(["submitted"]),
  check_run: new Set(["created", "completed"]),
};

function actionSupported(event: string, json: unknown): boolean | null {
  const supported = SUPPORTED_ACTIONS[event];
  if (!supported) return null;
  const p = actionProbe.safeParse(json);
  if (!p.success) return null; // malformed — the full parse errors
  return supported.has(p.data.action);
}

/** Parse + normalize a verified delivery body. `error` outcome means
 *  the envelope failed bounded parsing — the delivery is recorded
 *  (signature was valid) but produces no evidence. */
export function normalizeGitHubEvent(
  event: string,
  rawBody: string,
  receivedAtMs: number,
): NormalizeResult {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { rows: [], outcome: "error", error: "invalid JSON" };
  }
  if (actionSupported(event, json) === false) {
    return { rows: [], outcome: "ignored_unsupported" };
  }
  switch (event) {
    case "pull_request": {
      const p = pullRequestEventSchema.safeParse(json);
      return p.success
        ? normalizePullRequest(p.data, receivedAtMs)
        : { rows: [], outcome: "error", error: "pull_request envelope" };
    }
    case "pull_request_review": {
      const p = pullRequestReviewEventSchema.safeParse(json);
      return p.success
        ? normalizeReview(p.data, receivedAtMs)
        : {
            rows: [],
            outcome: "error",
            error: "pull_request_review envelope",
          };
    }
    case "check_run": {
      const p = checkRunEventSchema.safeParse(json);
      return p.success
        ? normalizeCheckRun(p.data, receivedAtMs)
        : { rows: [], outcome: "error", error: "check_run envelope" };
    }
    case "push": {
      const p = pushEventSchema.safeParse(json);
      return p.success
        ? normalizePush(p.data, receivedAtMs)
        : { rows: [], outcome: "error", error: "push envelope" };
    }
    case "status": {
      const p = statusEventSchema.safeParse(json);
      return p.success
        ? normalizeStatus(p.data, receivedAtMs)
        : { rows: [], outcome: "error", error: "status envelope" };
    }
    case "ping": {
      // Handshake event — acknowledged, never evidence-bearing.
      return pingEventSchema.safeParse(json).success
        ? { rows: [], outcome: "ignored_unsupported" }
        : { rows: [], outcome: "error", error: "ping envelope" };
    }
    default:
      return { rows: [], outcome: "ignored_unsupported" };
  }
}
