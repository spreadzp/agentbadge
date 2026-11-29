/**
 * EPIC-260 / SLICE-260-2 — GitHub collector: verified webhook →
 * evidence-layer rows.
 *
 * Pipeline (one atomic critical section):
 *   signature verify → delivery dedupe (X-GitHub-Delivery) →
 *   normalize gate (ignored/error short-circuit) → repo allowlist →
 *   per-row binding → insertOnce evidence → settle delivery outcome
 *
 * Invariants:
 * - a bad signature 401s BEFORE any row exists — a forged
 *   deliveryId can never squat the dedupe key.
 * - redelivery of a SETTLED deliveryId is a no-op; redelivery of an
 *   UNSETTLED one reprocesses (evidence dedupe makes that safe —
 *   G30: no duplicates either way).
 * - ignored events (ping, unmapped actions) and unparseable bodies
 *   settle before the allowlist gate — an ignored event owes no
 *   repository lookup, and a malformed body can't be trusted to name
 *   one.
 * - repo outside the allowlist is recorded and dropped (D-260-20.3
 *   dedicated demo repo).
 * - binding, trust order: `pd/<executionId>` branch marker verified
 *   against a live execution → PR link (check_run inherits the bound
 *   PR's execution) → commit_sha (a CI row on SHA X is evidence
 *   ABOUT that commit — content-addressed, not claimable). Each row
 *   records `boundVia` in its payload. actorMatch = actorLogin ===
 *   bound githubIdentity — an accountability link, not authorship
 *   proof (D-260-6).
 * - payload text is never interpreted: rows carry bounded
 *   structural fields only (D-260-20.4).
 */

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import { nowOf, type ProcessDemoDeps } from "../service";
import { actorMatchOf, resolveBinding } from "./binding";
import { normalizeGitHubEvent } from "./normalize";
import { verifyGitHubSignature } from "./sign";

const sha256hex = (s: string) =>
  createHash("sha256").update(s, "utf8").digest("hex");

const repoIdProbe = z
  .object({
    repository: z.object({ id: z.number().int().positive() }).passthrough(),
  })
  .passthrough();

export interface WebhookIngestInput {
  /** X-GitHub-Delivery */
  deliveryId: string;
  /** X-GitHub-Event */
  event: string;
  /** X-Hub-Signature-256 — raw header value. */
  signatureHeader?: string;
  /** Raw request body (capped upstream). */
  rawBody: string;
  /** X-GitHub-Hook-Action — recorded on the delivery row for audit
   *  (the event name still discriminates handling). */
  action?: string;
}

export interface WebhookIngestDeps extends ProcessDemoDeps {
  /** Resolved webhook secret — undefined → 503 (honest absent). */
  webhookSecret?: string;
}

export type IngestResult =
  | {
      ok: true;
      duplicate: boolean;
      outcome: string;
      evidenceInserted: number;
      evidenceDeduped: number;
      deliveryId: string;
    }
  | { ok: false; status: 400 | 401 | 503; code: string; message: string };

/**
 * Ingest one verified-or-not webhook delivery. Everything — dedupe
 * claim, allowlist drop, evidence writes, outcome settle — happens
 * inside `stores.atomic`, so a crash leaves either a fully recorded
 * delivery or none (an unsettled row gets reprocessed on the GH
 * retry).
 */
export async function ingestGitHubWebhook(
  input: WebhookIngestInput,
  deps: WebhookIngestDeps,
): Promise<IngestResult> {
  if (!deps.webhookSecret) {
    return {
      ok: false,
      status: 503,
      code: "GITHUB_WEBHOOK_UNCONFIGURED",
      message: "PD_GITHUB_WEBHOOK_SECRET is not set — surface absent",
    };
  }
  if (
    !verifyGitHubSignature(
      deps.webhookSecret,
      input.signatureHeader,
      input.rawBody,
    )
  ) {
    return {
      ok: false,
      status: 401,
      code: "BAD_SIGNATURE",
      message: "X-Hub-Signature-256 verification failed",
    };
  }
  if (!input.deliveryId || !input.event) {
    return {
      ok: false,
      status: 400,
      code: "BAD_DELIVERY",
      message: "X-GitHub-Delivery / X-GitHub-Event required",
    };
  }

  const receivedAtMs = nowOf(deps);
  const payloadHash = sha256hex(input.rawBody);
  let parsedBody: unknown = null;
  try {
    parsedBody = JSON.parse(input.rawBody);
  } catch {
    parsedBody = null;
  }
  const repoProbe =
    parsedBody === null
      ? null
      : repoIdProbe.safeParse(parsedBody);
  const repositoryId = repoProbe?.success
    ? repoProbe.data.repository.id
    : null;
  const normalized =
    parsedBody === null
      ? ({ rows: [], outcome: "error", error: "invalid JSON" } as const)
      : normalizeGitHubEvent(input.event, input.rawBody, receivedAtMs);

  return deps.stores.atomic(async (s) => {
    const claim = await s.deliveries.insertOnce({
      id: randomUUID(),
      deliveryId: input.deliveryId,
      event: input.event,
      action: input.action ?? null,
      repositoryId,
      signatureOk: true,
      outcome: "received",
      payloadHash,
      payload: (parsedBody ?? { malformed: true }) as never,
      receivedAtMs,
    });
    if (!claim.inserted && claim.record.processedAtMs !== null) {
      return {
        ok: true as const,
        duplicate: true,
        outcome: "duplicate",
        evidenceInserted: 0,
        evidenceDeduped: 0,
        deliveryId: input.deliveryId,
      };
    }
    const settle = (outcome: string, error?: string) =>
      s.deliveries.markProcessed(
        claim.record.id,
        outcome,
        error ?? null,
        receivedAtMs,
      );
    const ignored = (outcome: string) => ({
      ok: true as const,
      duplicate: !claim.inserted,
      outcome,
      evidenceInserted: 0,
      evidenceDeduped: 0,
      deliveryId: input.deliveryId,
    });

    // Normalize gate before allowlist: ignored events (ping, unmapped
    // actions) and unparseable bodies never need a repository lookup —
    // a malformed payload's `repository` field is untrustworthy anyway.
    if (normalized.outcome === "ignored_unsupported") {
      await settle("ignored_unsupported");
      return ignored("ignored_unsupported");
    }
    if (normalized.outcome === "error") {
      await settle("error", normalized.error);
      return ignored("error");
    }
    if (repositoryId === null) {
      await settle("repo_missing");
      return ignored("repo_missing");
    }
    const repo = await s.repositories.getByRepositoryId(repositoryId);
    if (!repo || repo.status !== "active") {
      await settle("repo_not_allowed");
      return ignored("repo_not_allowed");
    }

    let inserted = 0;
    let deduped = 0;
    for (const row of normalized.rows) {
      const binding = await resolveBinding(row, s);
      const r = await s.evidence.insertOnce({
        id: randomUUID(),
        dedupeKey: row.dedupeKey,
        kind: row.kind,
        repositoryId: row.repositoryId,
        taskId: binding?.taskId ?? null,
        executionId: binding?.executionId ?? null,
        agentId: binding?.agentId ?? null,
        prNumber: row.prNumber ?? row.prNumberHint ?? null,
        commitSha: row.commitSha ?? null,
        actorLogin: row.actorLogin ?? null,
        actorMatch: actorMatchOf(row, binding),
        url: row.url ?? null,
        occurredAtMs: row.occurredAtMs,
        receivedAtMs,
        deliveryId: input.deliveryId,
        payloadHash,
        payload: {
          ...row.fields,
          ...(binding ? { boundVia: binding.via } : {}),
        } as never,
      });
      if (r.inserted) inserted += 1;
      else deduped += 1;
    }
    // Everything reaching here normalized successfully — ignored and
    // error outcomes already settled above.
    const outcome = "recorded";
    await settle(outcome);
    return {
      ok: true as const,
      // !claim.inserted → this was an unsettled redelivery we
      // reprocessed — still a duplicate delivery at the edge.
      duplicate: !claim.inserted,
      outcome,
      evidenceInserted: inserted,
      evidenceDeduped: deduped,
      deliveryId: input.deliveryId,
    };
  });
}
