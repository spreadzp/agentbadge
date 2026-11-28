/**
 * SLICE-260-4 (MYPROJ-3184): three-factor acceptance on the LATEST
 * pinned snapshot. AC matrix:
 *
 *   1. reviewer(bound, role-bound identity) + CI@pinned head_sha +
 *      independent verifier → ACCEPTED; reviewer's assignment
 *      concludes (D-260-12)
 *   2. CI on a DIFFERENT sha / missing reviewer → HOLD, never accept;
 *      reviewer↔CI divergence → REJECTED|HOLD, never autopay
 *   3. coder-authored approval on their own PR ≠ reviewer factor
 *   4. decided verdict is immutable — idempotent replay only
 *   5. verifier seam down → VERIFIER_UNAVAILABLE typed terminal
 *   6. after rework the verdict judges the NEW snapshot — evidence
 *      on the stale sha does not transfer
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";

import { createProcessDemoRoutes } from "../../src/server/routes/process-demo";
import { createMemoryAgentRegistrationStore } from "../../src/server/lib/agent-registration/store";
import { executionBranch } from "../../src/server/lib/process-demo/evidence-contracts";
import { FakeProviderAdapter } from "../../src/server/lib/process-demo/providers";
import {
  FakeEscrowAdapter,
  FakeVerifierAdapter,
} from "../../src/server/lib/process-demo/settlement-fakes";
import {
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const SECRET = "whsec_test_2604";
const CODER = `eip155:5042003:0x${"a".repeat(40)}:11`;
const REVIEWER = `eip155:5042003:0x${"c".repeat(40)}:12`;
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA9 = "e".repeat(40);
const BASE_SHA = "f".repeat(40);
const REPO_ID = 99887766;
const REPO = {
  id: REPO_ID,
  name: "demo-repo",
  full_name: "acme/demo-repo",
  owner: { login: "acme" },
  default_branch: "main",
};

let NOW = 1_800_000_000_000;
const now = () => NOW;

let db: Database;
let app: Hono;
let opKey: string;
let hermes: FakeProviderAdapter;
let devin: FakeProviderAdapter;
let escrow: FakeEscrowAdapter;
let verifier: FakeVerifierAdapter;
let registrations: ReturnType<typeof createMemoryAgentRegistrationStore>;

const sign = (body: string) =>
  `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;

async function req(
  method: string,
  path: string,
  body?: unknown,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ status: number; body: any }> {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json", "x-admin-key": opKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
}

async function gh(body: string, event: string) {
  return app.fetch(
    new Request("http://localhost/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": `del-${Math.random().toString(36).slice(2)}`,
        "x-github-event": event,
        "x-hub-signature-256": sign(body),
      },
      body,
    }),
  );
}

const prEvent = (branch: string, sha: string, action = "opened") =>
  JSON.stringify({
    action,
    number: 7,
    pull_request: {
      number: 7,
      title: "t",
      head: { ref: branch, sha },
      base: { ref: "main", sha: BASE_SHA },
      user: { login: "hermes-bot" },
      html_url: "https://github.com/acme/demo-repo/pull/7",
      created_at: "2026-11-28T10:00:00Z",
    },
    repository: REPO,
    sender: { login: "hermes-bot" },
  });

const checkRunEvent = (sha: string, conclusion = "success", id = 424242) =>
  JSON.stringify({
    action: "completed",
    check_run: {
      id,
      name: "build",
      head_sha: sha,
      status: "completed",
      conclusion,
      pull_requests: [{ number: 7 }],
    },
    repository: REPO,
    sender: { login: "github-actions[bot]" },
  });

const reviewEvent = (
  login: string,
  state: string,
  commitId: string,
  id = 777001,
) =>
  JSON.stringify({
    action: "submitted",
    review: {
      id,
      state,
      commit_id: commitId,
      user: { login },
      html_url: "https://github.com/acme/demo-repo/pull/7#r777001",
      submitted_at: "2026-11-28T11:00:00Z",
    },
    pull_request: {
      number: 7,
      title: "t",
      head: { ref: "pd/x", sha: commitId },
      base: { ref: "main", sha: BASE_SHA },
      user: { login: "hermes-bot" },
      html_url: "https://github.com/acme/demo-repo/pull/7",
      created_at: "2026-11-28T10:00:00Z",
    },
    repository: REPO,
    sender: { login },
  });

async function setup() {
  await req("POST", "/admin/process-demo/repositories", {
    repositoryId: REPO_ID,
    owner: "acme",
    name: "demo-repo",
  });
  for (const [agentId, provider, ghLogin, wallet] of [
    [CODER, "hermes", "hermes-bot", `0x${"1".repeat(40)}`],
    [REVIEWER, "devin", "devin-bot", `0x${"2".repeat(40)}`],
  ] as const) {
    await registrations.put({
      agentId,
      registryAddress: `0x${"a".repeat(40)}`,
      registryTx: `0x${"b".repeat(64)}`,
      name: agentId.slice(-4),
      keyHash: `kh-${agentId.slice(-4)}`,
      tier: "observer",
      status: "active",
      createdAt: NOW,
    });
    const r = await req("POST", "/admin/process-demo/agents", {
      agentId,
      provider,
      githubIdentity: ghLogin,
      payoutWallet: wallet,
    });
    expect(r.status).toBe(200);
  }
  const t = await req("POST", "/admin/process-demo/tasks", {
    projectId: "demo-1",
    title: "t",
    spec: { repositoryId: REPO_ID, instructions: { goal: "fix the bug" } },
  });
  // S5: money estimate is required before any launch (D-260-15).
  await req("POST", `/admin/process-demo/tasks/${t.body.task.id}/estimate`, {
    total: "50.00",
    roleBudgets: { coder: "30.00", reviewer: "20.00" },
    includedReworkIterations: 3,
  });
  return t.body.task;
}

async function assign(taskId: string, agentId: string, role: string) {
  const a = await req("POST", "/admin/process-demo/assignments", {
    taskId,
    agentId,
    role,
  });
  return a.body.execution;
}

/** Task → both execs RUNNING → PR (+optional green CI@SHA1) →
 *  snapshot → REVIEW. `ci:false` leaves the pinned sha without CI —
 *  the "CI elsewhere ≠ CI here" setup. */
async function toReview(opts: { ci?: boolean } = {}) {
  const task = await setup();
  const coder = await assign(task.id, CODER, "coder");
  const reviewer = await assign(task.id, REVIEWER, "reviewer");
  await req("POST", `/admin/process-demo/executions/${coder.id}/launch`, {});
  await req(
    "POST",
    `/admin/process-demo/executions/${reviewer.id}/launch`,
    {},
  );
  await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
  if (opts.ci !== false) await gh(checkRunEvent(SHA1), "check_run");
  await req(
    "POST",
    `/admin/process-demo/executions/${coder.id}/submissions`,
    { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
  );
  await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
    to: "SUBMITTED",
  });
  await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
    to: "REVIEW",
  });
  return { task, coder, reviewer };
}

beforeEach(async () => {
  NOW = 1_800_000_000_000;
  db = createDatabase({ enabled: false });
  registrations = createMemoryAgentRegistrationStore();
  const opStore = createMemoryOperatorStore();
  opKey = (await seedOperator(opStore, "PD Ops")).key;
  hermes = new FakeProviderAdapter("hermes");
  devin = new FakeProviderAdapter("devin");
  escrow = new FakeEscrowAdapter();
  verifier = new FakeVerifierAdapter();
  app = new Hono();
  app.route(
    "/",
    createProcessDemoRoutes({
      getDb: () => db,
      operatorStore: opStore,
      registrations,
      ledger: db.econLedger,
      webhookSecret: SECRET,
      ciAllowlist: ["github-actions[bot]", "ci-bot"],
      providers: { hermes, devin },
      escrow,
      verifier,
      now,
    }),
  );
});

// ─── AC-1: three-factor ACCEPTED + reviewer assignment closes ─────

describe("AC-1 three-factor verdict", () => {
  it("approve + CI@sha + verifier approve → ACCEPTED; reviewer exec concludes", async () => {
    const { coder, reviewer } = await toReview();
    await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.status).toBe(200);
    expect(v.body.verdict.decision).toBe("ACCEPTED");
    expect(v.body.verdict.signature).toBe("0xfakeverdict");
    expect(v.body.verdict.reviewerVerdict).toBe("APPROVED");
    expect(v.body.verdict.ciVerdict).toBe("PASSED");
    expect(v.body.execution.state).toBe("ACCEPTED");
    const r = await req(
      "GET",
      `/admin/process-demo/executions/${reviewer.id}`,
    );
    expect(r.body.execution.state).toBe("ACCEPTED");
    // The verifier saw the bound-evidence ids (consistency check input).
    expect(verifier.seen[0]!.headSha).toBe(SHA1);
    expect(verifier.seen[0]!.evidenceIds.length).toBeGreaterThan(0);
  });
});

// ─── AC-2/3: factor matrix — never autopay on divergence ──────────

describe("AC-2 decision matrix", () => {
  it("CI on a DIFFERENT sha → HOLD CI_MISSING (not transferred)", async () => {
    const { coder, reviewer } = await toReview({ ci: false });
    // Green CI — but on SHA9, not the pinned SHA1.
    await gh(checkRunEvent(SHA9), "check_run");
    await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("HOLD");
    expect(v.body.verdict.reasonCodes).toContain("CI_MISSING_ON_PINNED_SHA");
    expect(v.body.execution.state).toBe("HOLD");
    // The reviewer's substantive review still concluded their work.
    const r = await req(
      "GET",
      `/admin/process-demo/executions/${reviewer.id}`,
    );
    expect(r.body.execution.state).toBe("ACCEPTED");
  });

  it("approved + CI failed on pinned sha → REJECTED", async () => {
    const { coder, reviewer } = await toReview();
    // A later CI run (distinct run id) on the SAME sha reports failure
    // — the latest observed verdict on the pinned sha wins.
    await gh(checkRunEvent(SHA1, "failure", 424243), "check_run");
    await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("REJECTED");
    expect(v.body.verdict.reasonCodes).toContain("CI_FAILED_ON_PINNED_SHA");
    expect(v.body.execution.state).toBe("REJECTED");
    const r = await req(
      "GET",
      `/admin/process-demo/executions/${reviewer.id}`,
    );
    expect(r.body.execution.state).toBe("ACCEPTED");
  });

  it("no reviewer evidence → HOLD REVIEWER_MISSING", async () => {
    const { coder } = await toReview();
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("HOLD");
    expect(v.body.verdict.reasonCodes).toContain("REVIEWER_MISSING");
  });

  it("coder approving their own PR ≠ reviewer factor", async () => {
    const { coder } = await toReview();
    await gh(reviewEvent("hermes-bot", "approved", SHA1), "pull_request_review");
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("HOLD");
    expect(v.body.verdict.reasonCodes).toContain("REVIEWER_MISSING");
  });

  it("changes_requested → HOLD; reviewer assignment still concludes (D-260-12)", async () => {
    const { coder, reviewer } = await toReview();
    await gh(
      reviewEvent("devin-bot", "changes_requested", SHA1),
      "pull_request_review",
    );
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("HOLD");
    expect(v.body.verdict.reasonCodes).toContain(
      "REVIEWER_CHANGES_REQUESTED",
    );
    const r = await req(
      "GET",
      `/admin/process-demo/executions/${reviewer.id}`,
    );
    expect(r.body.execution.state).toBe("ACCEPTED");
  });

  it("verifier dissent → HOLD VERIFIER_DISSENT, never autopay", async () => {
    const { coder } = await toReview();
    await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
    verifier.outcome = "REJECT";
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("HOLD");
    expect(v.body.verdict.reasonCodes).toContain("VERIFIER_DISSENT");
  });
});

// ─── AC-4/5: immutability + seam failure ──────────────────────────

describe("AC-4 replay + AC-5 seam failure", () => {
  it("decided verdict replays idempotently; different attempt → 409", async () => {
    const { coder } = await toReview();
    await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
    const v1 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      { idempotencyKey: "verdict-req-1" },
    );
    expect(v1.body.verdict.decision).toBe("ACCEPTED");
    const v2 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      { idempotencyKey: "verdict-req-1" },
    );
    expect(v2.body.replayed).toBe(true);
    expect(v2.body.verdict.id).toBe(v1.body.verdict.id);
    // A bare re-attempt on the decided snapshot is an immutability
    // breach (VERDICT_IMMUTABLE 409).
    const v3 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v3.status).toBe(409);
  });

  it("verifier seam throws → VERIFIER_UNAVAILABLE typed terminal", async () => {
    const { coder } = await toReview();
    await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
    verifier.failNext = new Error("verifier endpoint 502");
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.status).toBe(409);
    const ex = await req(
      "GET",
      `/admin/process-demo/executions/${coder.id}`,
    );
    expect(ex.body.execution.state).toBe("VERIFIER_UNAVAILABLE");
  });
});

// ─── AC-6: verdicts pin to the LATEST snapshot ────────────────────

describe("AC-6 latest snapshot only", () => {
  it("after rework, evidence on the stale sha does not satisfy the verdict", async () => {
    const { coder } = await toReview();
    // Reviewer verdict on iteration 1 → changes_requested → HOLD.
    await gh(
      reviewEvent("devin-bot", "changes_requested", SHA1),
      "pull_request_review",
    );
    const v1 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v1.body.verdict.decision).toBe("HOLD");
    // HOLD-parked exec resumes to REVIEW, then rework → new iteration.
    await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
      to: "REVIEW",
    });
    const rw = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/rework`,
      { reason: "address the review" },
    );
    expect(rw.status).toBe(200);
    await gh(prEvent(executionBranch(coder.id), SHA2, "synchronize"), "pull_request");
    await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/submissions`,
      { prNumber: 7, headSha: SHA2, baseSha: BASE_SHA },
    );
    await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
      to: "SUBMITTED",
    });
    await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
      to: "REVIEW",
    });
    // Stale-iteration evidence only: CI+review on SHA1 — must NOT
    // satisfy iteration 2.
    const v2 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v2.body.verdict.decision).toBe("HOLD");
    expect(v2.body.verdict.snapshotId).not.toBe(v1.body.verdict.snapshotId);
    expect(v2.body.verdict.reasonCodes).toContain("CI_MISSING_ON_PINNED_SHA");
    // Now deliver evidence on SHA2 → ACCEPTED.
    await gh(checkRunEvent(SHA2, "success", 424244), "check_run");
    await gh(
      reviewEvent("devin-bot", "approved", SHA2, 777002),
      "pull_request_review",
    );
    const v3 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v3.body.verdict.decision).toBe("ACCEPTED");
    expect(v3.body.execution.state).toBe("ACCEPTED");
  });
});
