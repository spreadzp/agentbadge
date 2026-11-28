/**
 * SLICE-260-5 (MYPROJ-3185): resource metering + rework limit.
 * AC matrix:
 *
 *   4. usage facts are append-only, keyed (executionId, operationId);
 *      source is recorded (agent_reported|provider_reported|verified)
 *      and the four token categories NEVER collapse (G35/G36)
 *   5. budget signals: BUDGET_WARNING ≥80% / BUDGET_EXHAUSTED ≥100%
 *      of the slice estimate — recorded facts, one per estimate
 *      version (a new version = operator-approved budget bump = new
 *      epoch), never auto-penalties
 *   6. overrun classification uses the reference vocabulary, needs
 *      an actual overrun, and re-classification appends (never rewrites)
 *   7. rework beyond includedReworkIterations → REVIEW→HOLD_FOR_OPERATOR;
 *      no new session, no auto-budget (G25)
 *   8. a reworked iteration settles each role ONCE — rework is never
 *      a new payout hop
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

const SECRET = "whsec_test_2605m";
const CODER = `eip155:5042003:0x${"a".repeat(40)}:21`;
const REVIEWER = `eip155:5042003:0x${"c".repeat(40)}:22`;
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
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

async function setup(includedReworkIterations = 3) {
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
    await req("POST", "/admin/process-demo/agents", {
      agentId,
      provider,
      githubIdentity: ghLogin,
      payoutWallet: wallet,
    });
  }
  const t = await req("POST", "/admin/process-demo/tasks", {
    projectId: "demo-1",
    title: "t",
    spec: { repositoryId: REPO_ID, instructions: { goal: "g" } },
  });
  const task = t.body.task;
  const e = await req("POST", `/admin/process-demo/tasks/${task.id}/estimate`, {
    total: "35",
    roleBudgets: { coder: "25", reviewer: "10" },
    includedReworkIterations,
  });
  expect(e.status).toBe(200);
  const a = async (agentId: string, role: string) =>
    (
      await req("POST", "/admin/process-demo/assignments", {
        taskId: task.id,
        agentId,
        role,
      })
    ).body.execution;
  const coder = await a(CODER, "coder");
  const reviewer = await a(REVIEWER, "reviewer");
  for (const ex of [coder, reviewer]) {
    await req("POST", `/admin/process-demo/executions/${ex.id}/launch`, {});
  }
  return { task, coder, reviewer };
}

/** Coder → REVIEW on the given sha (PR + snapshot pinned). */
async function coderToReview(execId: string, sha: string, action = "opened") {
  await gh(prEvent(executionBranch(execId), sha, action), "pull_request");
  const s = await req(
    "POST",
    `/admin/process-demo/executions/${execId}/submissions`,
    { prNumber: 7, headSha: sha, baseSha: BASE_SHA },
  );
  expect(s.status).toBe(200);
  await req("POST", `/admin/process-demo/executions/${execId}/transition`, {
    to: "SUBMITTED",
  });
  await req("POST", `/admin/process-demo/executions/${execId}/transition`, {
    to: "REVIEW",
  });
}

const sliceEstimate = (
  execId: string,
  inputTokens: number,
  outputTokens: number,
  over: Record<string, unknown> = {},
) =>
  req("POST", `/admin/process-demo/executions/${execId}/estimate`, {
    roleRequirement: "senior coder",
    estimatedInputTokens: inputTokens,
    estimatedOutputTokens: outputTokens,
    reward: { amount: "25" },
    estimationVersion: "est-v1",
    ...over,
  });

const usage = (execId: string, over: Record<string, unknown>) =>
  req("POST", `/admin/process-demo/executions/${execId}/usage`, over);

beforeEach(async () => {
  NOW = 1_800_000_000_000;
  db = createDatabase({ enabled: false });
  registrations = createMemoryAgentRegistrationStore();
  const opStore = createMemoryOperatorStore();
  opKey = (await seedOperator(opStore, "PD Ops")).key;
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
      providers: {
        hermes: new FakeProviderAdapter("hermes"),
        devin: new FakeProviderAdapter("devin"),
      },
      escrow: new FakeEscrowAdapter(),
      verifier: new FakeVerifierAdapter(),
      now,
    }),
  );
});

// ─── AC-4: usage facts — source + categories, idempotent ─────────

describe("AC-4 usage facts", () => {
  it("categories stay separate; source recorded; replay on operationId", async () => {
    const { coder } = await setup();
    const u1 = await usage(coder.id, {
      operationId: "op-1",
      inputTokens: 500,
      outputTokens: 120,
      cachedInputTokens: 80,
      reasoningTokens: 30,
      source: "agent_reported",
      model: "m-x",
    });
    expect(u1.status).toBe(200);
    expect(u1.body.usage.source).toBe("agent_reported");
    expect(u1.body.usage.cachedInputTokens).toBe(80);
    expect(u1.body.usage.reasoningTokens).toBe(30);
    // Budget basis = input+output ONLY (cached/reasoning are subsets).
    expect(u1.body.totals.usedTokens).toBe(620);
    expect(u1.body.totals.cachedInputTokens).toBe(80);

    const replay = await usage(coder.id, {
      operationId: "op-1",
      inputTokens: 999,
      outputTokens: 999,
      source: "verified",
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    // The original fact wins — categories never rewritten.
    expect(replay.body.usage.inputTokens).toBe(500);
    expect(replay.body.totals.usedTokens).toBe(620);

    const u2 = await usage(coder.id, {
      operationId: "op-2",
      inputTokens: 10,
      source: "provider_reported",
    });
    expect(u2.body.totals.usedTokens).toBe(630);
    const view = await req(
      "GET",
      `/admin/process-demo/executions/${coder.id}/usage`,
    );
    expect(view.body.rows).toHaveLength(2);
    expect(view.body.totals.reasoningTokens).toBe(30);
  });
});

// ─── AC-5: budget signals per estimate epoch ──────────────────────

describe("AC-5 budget signals", () => {
  it("WARNING@80%/EXHAUSTED@100% land once; new version opens a new epoch", async () => {
    const { coder } = await setup();
    const e1 = await sliceEstimate(coder.id, 600, 400); // budget 1000
    expect(e1.body.estimate.version).toBe(1);

    // 500 → NONE; 850 → WARNING; 1050 → EXHAUSTED (v1 epoch).
    const a = await usage(coder.id, {
      operationId: "op-a",
      inputTokens: 500,
      source: "agent_reported",
    });
    expect(a.body.budgetSignal).toBe("NONE");
    expect(a.body.events).toHaveLength(0);
    const b = await usage(coder.id, {
      operationId: "op-b",
      inputTokens: 350,
      source: "agent_reported",
    });
    expect(b.body.budgetSignal).toBe("BUDGET_WARNING");
    expect(b.body.events.map((e: { kind: string }) => e.kind)).toEqual([
      "BUDGET_WARNING",
    ]);
    const c = await usage(coder.id, {
      operationId: "op-c",
      inputTokens: 200,
      source: "provider_reported",
    });
    expect(c.body.budgetSignal).toBe("BUDGET_EXHAUSTED");
    // Jumped a band: EXHAUSTED lands (WARNING already recorded — once).
    expect(c.body.events.map((e: { kind: string }) => e.kind)).toEqual([
      "BUDGET_EXHAUSTED",
    ]);
    // Events are recorded facts — a replay adds nothing.
    const again = await usage(coder.id, {
      operationId: "op-c",
      inputTokens: 200,
      source: "verified",
    });
    expect(again.body.events).toHaveLength(0);

    // Operator-approved budget bump = estimate v2 = new epoch.
    const noReason = await sliceEstimate(coder.id, 700, 500);
    expect(noReason.status).toBe(400);
    const e2 = await sliceEstimate(coder.id, 700, 500, {
      reason: "approved extra budget — scope grew",
    });
    expect(e2.body.estimate.version).toBe(2);
    // 1050/1200 = 87.5% → the next fact re-fires WARNING under v2.
    const d = await usage(coder.id, {
      operationId: "op-d",
      inputTokens: 100,
      source: "provider_reported",
    });
    expect(d.body.estimateVersion).toBe(2);
    expect(d.body.events.map((e: { kind: string }) => e.kind)).toEqual([
      "BUDGET_WARNING",
    ]);

    const view = await req(
      "GET",
      `/admin/process-demo/executions/${coder.id}/usage`,
    );
    const kinds = view.body.events.map(
      (e: { estimateVersion: number; kind: string }) =>
        `v${e.estimateVersion}:${e.kind}`,
    );
    expect(kinds).toEqual([
      "v1:BUDGET_WARNING",
      "v1:BUDGET_EXHAUSTED",
      "v2:BUDGET_WARNING",
    ]);
  });
});

// ─── AC-6: overrun classification ─────────────────────────────────

describe("AC-6 overrun classification", () => {
  it("needs a real overrun; vocabulary enforced; re-classify appends", async () => {
    const { coder, reviewer } = await setup();
    await sliceEstimate(coder.id, 600, 400); // budget 1000
    await sliceEstimate(reviewer.id, 100, 100);

    // No overrun → cannot invent one.
    const none = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/overrun`,
      { reason: "inefficient_execution" },
    );
    expect(none.status).toBe(400);
    // Reviewer hasn't even used tokens.
    const none2 = await req(
      "POST",
      `/admin/process-demo/executions/${reviewer.id}/overrun`,
      { reason: "rework" },
    );
    expect(none2.status).toBe(400);
    // Off-vocabulary reason → 400.
    await usage(coder.id, {
      operationId: "op-x",
      inputTokens: 1100,
      source: "verified",
    });
    const bad = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/overrun`,
      { reason: "agent_was_lazy" },
    );
    expect(bad.status).toBe(400);

    const ok = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/overrun`,
      { reason: "context_overhead", notes: "repo map inflated prompts" },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.classification.usedTokens).toBe(1100);
    expect(ok.body.classification.budgetTokens).toBe(1000);

    // Re-classification appends — the latest verdict wins the read.
    const again = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/overrun`,
      { reason: "estimation_error" },
    );
    expect(again.status).toBe(200);
    const view = await req(
      "GET",
      `/admin/process-demo/executions/${coder.id}/usage`,
    );
    expect(view.body.classification.reason).toBe("estimation_error");
    const rows = await db.processDemo.overruns.listByExecution(coder.id);
    expect(rows).toHaveLength(2);
  });
});

// ─── AC-7: rework limit → HOLD_FOR_OPERATOR ──────────────────────

describe("AC-7 rework limit", () => {
  it("included=1: first rework launches, second parks at HOLD_FOR_OPERATOR", async () => {
    const { coder } = await setup(1);
    await coderToReview(coder.id, SHA1);
    const r1 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/rework`,
      { reason: "fix edge cases" },
    );
    expect(r1.status).toBe(200);
    expect(r1.body.execution.state).toBe("RUNNING");
    expect(r1.body.session.iteration).toBe(2);

    // Second round of work → REVIEW again.
    await coderToReview(coder.id, SHA2, "synchronize");
    const r2 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/rework`,
      { reason: "still failing lint" },
    );
    expect(r2.status).toBe(200);
    expect(r2.body.reworkLimited).toBe(true);
    expect(r2.body.session).toBeNull();
    expect(r2.body.execution.state).toBe("HOLD_FOR_OPERATOR");

    // Operator resolves: HOLD_FOR_OPERATOR → HOLD is a legal edge.
    const t = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/transition`,
      { to: "HOLD" },
    );
    expect(t.status).toBe(200);
  });

  it("included=0: even the first rework parks (estimate has no slack)", async () => {
    const { coder } = await setup(0);
    await coderToReview(coder.id, SHA1);
    const r = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/rework`,
      { reason: "changes" },
    );
    expect(r.body.reworkLimited).toBe(true);
    expect(r.body.execution.state).toBe("HOLD_FOR_OPERATOR");
  });
});

// ─── AC-8: rework ≠ new payout hop ────────────────────────────────

describe("AC-8 rework payout invariance", () => {
  it("reworked iteration settles each role ONCE", async () => {
    const { task, coder, reviewer } = await setup(3);
    await coderToReview(coder.id, SHA1);
    await req("POST", `/admin/process-demo/executions/${coder.id}/rework`, {
      reason: "changes requested",
    });
    // Iteration 2 lands accepted: fresh head + green CI + approve.
    await coderToReview(coder.id, SHA2, "synchronize");
    await gh(checkRunEvent(SHA2, "success", 525252), "check_run");
    await gh(
      reviewEvent("devin-bot", "approved", SHA2, 999001),
      "pull_request_review",
    );
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("ACCEPTED");

    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    const s = await req(
      "POST",
      `/admin/process-demo/tasks/${task.id}/settle`,
      {},
    );
    expect(s.status).toBe(200);
    expect(s.body.results).toHaveLength(2); // coder + reviewer, once each
    expect(
      s.body.results.every((r: { status: string }) => r.status === "CONFIRMED"),
    ).toBe(true);

    const econ = await req(
      "GET",
      `/admin/process-demo/tasks/${task.id}/economics`,
    );
    expect(econ.body.payment.actualPaid).toBe("35");
    expect(econ.body.performance.rework.reworksUsed).toBe(1);
    expect(econ.body.performance.rework.includedReworkIterations).toBe(3);
    // Reviewer row exists as resource economy member too.
    const revRow = econ.body.resource.executions.find(
      (e: { executionId: string }) => e.executionId === reviewer.id,
    );
    expect(revRow.role).toBe("reviewer");
  });
});
