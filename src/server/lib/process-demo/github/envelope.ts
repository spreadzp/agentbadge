/**
 * EPIC-260 / SLICE-260-2 — GitHub webhook envelope schemas.
 *
 * Bounded parsing of the delivery body AFTER signature verify. The
 * payload is untrusted data (D-260-20.4): we extract ONLY the
 * structural fields the evidence layer needs — ids, refs, SHAs,
 * logins, timestamps, urls — and never free text (title/body/
 * comment/message stay sealed on the delivery row for forensics).
 * Field caps exist so a malformed body fails `safeParse` → the
 * delivery settles `error`, not a crash.
 */

import { z } from "zod";

const login = z.string().min(1).max(100);
const sha40 = z.string().regex(/^[0-9a-f]{40}$/i, "not a 40-hex sha");
const ref = z.string().min(1).max(256);
const url = z.string().max(1024);
const isoTs = z.string().max(64);

const repositorySchema = z
  .object({
    id: z.number().int().positive(),
    name: z.string().min(1).max(100),
    full_name: z.string().min(1).max(210),
    owner: z.object({ login }).passthrough(),
    default_branch: ref.optional(),
  })
  .passthrough();

const userSchema = z.object({ login }).passthrough();

const pullRequestSchema = z
  .object({
    number: z.number().int().positive(),
    head: z.object({ ref, sha: sha40 }).passthrough(),
    base: z.object({ ref, sha: sha40 }).passthrough(),
    user: userSchema,
    html_url: url.optional(),
    created_at: isoTs.optional(),
    updated_at: isoTs.optional(),
  })
  .passthrough();

export const pullRequestEventSchema = z
  .object({
    action: z.string().min(1).max(64),
    number: z.number().int().positive(),
    pull_request: pullRequestSchema,
    repository: repositorySchema,
    sender: userSchema,
  })
  .passthrough();
export type PullRequestEvent = z.infer<typeof pullRequestEventSchema>;

export const pullRequestReviewEventSchema = z
  .object({
    action: z.string().min(1).max(64),
    review: z
      .object({
        id: z.number().int().positive(),
        state: z.string().min(1).max(64),
        commit_id: sha40.optional(),
        user: userSchema,
        html_url: url.optional(),
        submitted_at: isoTs.optional(),
      })
      .passthrough(),
    pull_request: pullRequestSchema,
    repository: repositorySchema,
    sender: userSchema,
  })
  .passthrough();
export type PullRequestReviewEvent = z.infer<
  typeof pullRequestReviewEventSchema
>;

export const checkRunEventSchema = z
  .object({
    action: z.string().min(1).max(64),
    check_run: z
      .object({
        id: z.number().int().positive(),
        name: z.string().min(1).max(256),
        head_sha: sha40,
        status: z.string().min(1).max(64),
        conclusion: z.string().max(64).nullable().optional(),
        html_url: url.optional(),
        details_url: url.optional(),
        started_at: isoTs.nullable().optional(),
        completed_at: isoTs.nullable().optional(),
        pull_requests: z
          .array(z.object({ number: z.number().int().positive() }).passthrough())
          .max(50)
          .optional(),
      })
      .passthrough(),
    repository: repositorySchema,
    sender: userSchema,
  })
  .passthrough();
export type CheckRunEvent = z.infer<typeof checkRunEventSchema>;

export const pushEventSchema = z
  .object({
    ref: z.string().min(1).max(256),
    before: z.string().max(64).optional(),
    after: z.string().max(64).optional(),
    commits: z
      .array(
        z
          .object({
            id: sha40,
            timestamp: isoTs.optional(),
            url: url.optional(),
            author: z
              .object({ username: login.optional() })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .max(250)
      .optional(),
    head_commit: z
      .object({ id: sha40, timestamp: isoTs.optional() })
      .passthrough()
      .nullable()
      .optional(),
    pusher: z.object({ name: z.string().max(128).optional() }).passthrough().optional(),
    repository: repositorySchema,
    sender: userSchema,
  })
  .passthrough();
export type PushEvent = z.infer<typeof pushEventSchema>;

export const statusEventSchema = z
  .object({
    id: z.number().int().positive(),
    sha: sha40,
    state: z.string().min(1).max(32),
    context: z.string().min(1).max(256),
    target_url: url.nullable().optional(),
    created_at: isoTs.optional(),
    branches: z
      .array(z.object({ name: ref }).passthrough())
      .max(100)
      .optional(),
    repository: repositorySchema,
    sender: userSchema,
  })
  .passthrough();
export type StatusEvent = z.infer<typeof statusEventSchema>;

export const pingEventSchema = z
  .object({
    zen: z.string().max(256).optional(),
    repository: repositorySchema.optional(),
    sender: userSchema.optional(),
  })
  .passthrough();
export type PingEvent = z.infer<typeof pingEventSchema>;
