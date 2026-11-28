/**
 * SLICE-260-3 (MYPROJ-3183): external-agent orchestration — provider
 * launch, session audit, deadline sweep → typed failure terminals,
 * rework-assignment, duplicate-execution guard. AC matrix:
 *
 *   1. two providers (hermes coder, devin reviewer) start sessions;
 *      spec carries pd/<exec> branch + allowedActions + repo
 *   2. timeouts → AGENT_NOT_STARTED / AGENT_STALLED /
 *      SUBMISSION_MISSING / CI_STALLED / REVIEW_INCOMPLETE;
 *      provider-unreachable → skipped, never penalized
 *   3. CHANGES_REQUESTED → rework → REVIEW→RUNNING, iteration+1,
 *      new session carrying prior-snapshot context
 *   4. launch on non-ASSIGNED → 409; second assignment same
 *      task+agent → 409; unconfigured provider → 503 honest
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
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const SECRET = "whsec_test_2603";
const CODER = `eip155:5042003:0x${"a".repeat(40)}:11`;
const REVIEWER = `eip155:5042003:0x${"c".repeat(40)}:12`;
const WALLET = `0x${"1".repeat(40)}`;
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
let hermes: FakeProviderAdapter;
let devin: FakeProviderAdapter;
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
  const res = await app.fetch(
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
  return res;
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

const checkRunEvent = (action: string, sha: string) =>
  JSON.stringify({
    action,
    check_run: {
      id: 424242,
      name: "build",
      head_sha: sha,
      status: "completed",
      conclusion: "success",
      pull_requests: [{ number: 7 }],
    },
    repository: REPO,
    sender: { login: "github-actions[bot]" },
  });

async function setup() {
  await req("POST", "/admin/process-demo/repositories", {
    repositoryId: REPO_ID,
    owner: "acme",
    name: "demo-repo",
  });
  for (const [agentId, provider, ghLogin] of [
    [CODER, "hermes", "hermes-bot"],
    [REVIEWER, "devin", "devin-bot"],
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
      payoutWallet: WALLET,
    });
    expect(r.status).toBe(200);
  }
  const t = await req("POST", "/admin/process-demo/tasks", {
    projectId: "demo-1",
    title: "t",
    spec: { repositoryId: REPO_ID, instructions: { goal: "fix the bug" } },
  });
  // S5: money estimate is required before any launch (D-260-15).
  const e = await req("POST", `/admin/process-demo/tasks/${t.body.task.id}/estimate`, {
    total: "50.00",
    roleBudgets: { coder: "30.00", reviewer: "20.00" },
    includedReworkIterations: 3,
  });
  expect(e.status).toBe(200);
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

beforeEach(async () => {
  NOW = 1_800_000_000_000;
  db = createDatabase({ enabled: false });
  registrations = createMemoryAgentRegistrationStore();
  const opStore = createMemoryOperatorStore();
  opKey = (await seedOperator(opStore, "PD Ops")).key;
  hermes = new FakeProviderAdapter("hermes");
  devin = new FakeProviderAdapter("devin");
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
      now,
    }),
  );
});

// ─── AC-1: two providers launch + deliver a PR result ─────────────

describe("AC-1 provider launch", () => {
  it("hermes coder + devin reviewer start; spec carries branch/actions/repo", async () => {
    const task = await setup();
    const coder = await assign(task.id, CODER, "coder");
    const reviewer = await assign(task.id, REVIEWER, "reviewer");

    const l1 = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/launch`,
      { budget: { amount: "5", currency: "USDC" } },
    );
    expect(l1.status).toBe(200);
    expect(l1.body.execution.state).toBe("RUNNING");
    expect(l1.body.session.provider).toBe("hermes");

    const l2 = await req(
      "POST",
      `/admin/process-demo/executions/${reviewer.id}/launch`,
      {},
    );
    expect(l2.status).toBe(200);
    expect(l2.body.session.provider).toBe("devin");

    // Spec delivered to each provider: pd/<execId> branch, scoped
    // actions, allowlisted repo — nothing else.
    const spec = hermes.started[0]!;
    expect(spec.branch).toBe(executionBranch(coder.id));
    expect(spec.allowedActions).toEqual([
      "read_task",
      "branch_work",
      "commit",
      "open_pr",
    ]);
    expect(spec.repositoryId).toBe(REPO_ID);
    expect(spec.instructions).toEqual({ goal: "fix the bug" });
    expect(devin.started[0]!.branch).toBe(executionBranch(reviewer.id));

    // Collector sees the coder's PR → orchestration read reports the
    // detected artifact (fact), not just the provider's claim.
    await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
    const o = await req(
      "GET",
      `/admin/process-demo/executions/${coder.id}/orchestration`,
    );
    expect(o.body.detected.prNumber).toBe(7);
    expect(o.body.detected.commitSha).toBe(SHA1);
    expect(o.body.sessions).toHaveLength(1);
  });
});

// ─── AC-2: deadline sweep → typed failure terminals ───────────────

describe("AC-2 sweep → typed failures", () => {
  it("ASSIGNED past launchMs → AGENT_NOT_STARTED", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    NOW += 10 * 60_000;
    const s = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { launchMs: 5 * 60_000 },
    });
    const hit = s.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("AGENT_NOT_STARTED");
  });

  it("RUNNING + session still running past workMs → AGENT_STALLED", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    NOW += 50 * 60_000;
    const s = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { workMs: 45 * 60_000 },
    });
    const hit = s.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("AGENT_STALLED");
  });

  it("RUNNING + provider claims completed, collector saw no PR, grace → SUBMISSION_MISSING", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    const l = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/launch`,
      {},
    );
    hermes.setStatus(l.body.session.sessionRef, { status: "completed" });
    // First sweep observes the claim and stamps endedAtMs — the grace
    // clock starts at observation, not at the provider's word.
    const s1 = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { submissionGraceMs: 10 * 60_000, workMs: 999_999_999 },
    });
    expect(
      s1.body.actions.find(
        (a: { executionId: string }) => a.executionId === exec.id,
      ).to,
    ).toBe("skipped:submission_grace");
    NOW += 15 * 60_000;
    const s2 = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { submissionGraceMs: 10 * 60_000, workMs: 999_999_999 },
    });
    const hit = s2.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("SUBMISSION_MISSING");
  });

  it("provider claims completed AND PR is bound → skipped, no failure", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    const l = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/launch`,
      {},
    );
    hermes.setStatus(l.body.session.sessionRef, {
      status: "completed",
      prNumber: 7,
    });
    await gh(prEvent(executionBranch(exec.id), SHA1), "pull_request");
    NOW += 15 * 60_000;
    const s = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { submissionGraceMs: 1, workMs: 999_999_999 },
    });
    const hit = s.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("skipped:artifact_bound");
    const ex = await req(
      "GET",
      `/admin/process-demo/executions/${exec.id}`,
    );
    expect(ex.body.execution.state).toBe("RUNNING");
  });

  it("provider unreachable → skipped, execution keeps RUNNING", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    hermes.pollUnreachable = true;
    NOW += 50 * 60_000;
    const s = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { workMs: 1 },
    });
    const hit = s.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("skipped:provider_unreachable");
  });

  it("REVIEW + bound CI_STARTED without CI_COMPLETED + ciMs → CI_STALLED", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    const br = executionBranch(exec.id);
    await gh(prEvent(br, SHA1), "pull_request");
    await gh(checkRunEvent("created", SHA1), "check_run");
    await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/submissions`,
      { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
    );
    await req("POST", `/admin/process-demo/executions/${exec.id}/transition`, {
      to: "REVIEW",
    });
    NOW += 25 * 60_000;
    const s = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { ciMs: 20 * 60_000, reviewMs: 999_999_999 },
    });
    const hit = s.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("CI_STALLED");
  });

  it("REVIEW + reviewMs without verdict → REVIEW_INCOMPLETE", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    await gh(prEvent(executionBranch(exec.id), SHA1), "pull_request");
    await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/submissions`,
      { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
    );
    await req("POST", `/admin/process-demo/executions/${exec.id}/transition`, {
      to: "REVIEW",
    });
    NOW += 70 * 60_000;
    const s = await req("POST", "/admin/process-demo/orchestrate/sweep", {
      timeouts: { reviewMs: 60 * 60_000 },
    });
    const hit = s.body.actions.find(
      (a: { executionId: string }) => a.executionId === exec.id,
    );
    expect(hit.to).toBe("REVIEW_INCOMPLETE");
  });
});

// ─── AC-3: rework assignment ──────────────────────────────────────

describe("AC-3 rework", () => {
  it("CHANGES_REQUESTED → rework → REVIEW→RUNNING + session iter 2 + prior-snapshot context", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    const br = executionBranch(exec.id);
    await gh(prEvent(br, SHA1), "pull_request");
    await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/submissions`,
      { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
    );
    await req("POST", `/admin/process-demo/executions/${exec.id}/transition`, {
      to: "REVIEW",
    });
    const r = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/rework`,
      { reason: "changes requested: missing edge-case tests" },
    );
    expect(r.status).toBe(200);
    expect(r.body.execution.state).toBe("RUNNING");
    expect(r.body.session.iteration).toBe(2);
    // New execution context: the spec carries the prior pin.
    const spec = hermes.started.at(-1)!;
    expect(spec.reworkContext).toEqual({
      iteration: 2,
      priorPrNumber: 7,
      priorHeadSha: SHA1,
    });
    // Rework emits REWORK_ASSIGNMENT (work_offer re-offer).
    // emitEconomicEvent is fire-and-forget — settle the event loop.
    await new Promise((r) => setTimeout(r, 10));
    const econ = await db.econLedger.listBySourceId("process_demo", exec.id);
    const rework = econ.find(
      (e) =>
        (e.event.payload as { terms?: { demoEvent?: string } }).terms
          ?.demoEvent === "REWORK_ASSIGNMENT",
    );
    expect(rework).toBeTruthy();
  });

  it("rework outside REVIEW → 409; after rework a NEW snapshot pins", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    const r0 = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/rework`,
      { reason: "x" },
    );
    expect(r0.status).toBe(409);
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    const br = executionBranch(exec.id);
    await gh(prEvent(br, SHA1), "pull_request");
    await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/submissions`,
      { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
    );
    await req("POST", `/admin/process-demo/executions/${exec.id}/transition`, {
      to: "REVIEW",
    });
    await req("POST", `/admin/process-demo/executions/${exec.id}/rework`, {
      reason: "fix it",
    });
    // New iteration: a fresh PR head pins a second snapshot.
    await gh(prEvent(br, SHA2, "synchronize"), "pull_request");
    const p2 = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/submissions`,
      { prNumber: 7, headSha: SHA2, baseSha: BASE_SHA },
    );
    expect(p2.status).toBe(200);
    expect(p2.body.snapshot.iteration).toBe(2);
  });
});

// ─── AC-4: duplicate / misconfig guards ───────────────────────────

describe("AC-4 guards", () => {
  it("launch on RUNNING exec → 409; second assignment same task+agent → 409", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${exec.id}/launch`, {});
    const again = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/launch`,
      {},
    );
    expect(again.status).toBe(409);
    const dup = await req("POST", "/admin/process-demo/assignments", {
      taskId: task.id,
      agentId: CODER,
      role: "reviewer",
    });
    expect(dup.status).toBe(409); // same agent, second role — ROLE_CONFLICT
    const occ = await req("POST", "/admin/process-demo/assignments", {
      taskId: task.id,
      agentId: REVIEWER,
      role: "coder",
    });
    expect(occ.status).toBe(409); // role taken — ROLE_OCCUPIED
  });

  it("unconfigured provider → 503 PROVIDER_UNCONFIGURED, no state change", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    const adapterless = await import(
      "../../src/server/lib/process-demo/orchestrate"
    );
    await expect(
      adapterless.launchExecution(
        exec.id,
        {},
        {
          stores: db.processDemo,
          registrations,
          providers: {},
          now,
        },
        "op",
      ),
    ).rejects.toMatchObject({ code: "PROVIDER_UNCONFIGURED", status: 503 });
    const ex = await db.processDemo.executions.getById(exec.id);
    expect(ex?.state).toBe("ASSIGNED"); // no state change on config error
  });

  it("provider start throws → AGENT_NOT_STARTED typed terminal", async () => {
    const task = await setup();
    const exec = await assign(task.id, CODER, "coder");
    hermes.start = async () => {
      throw new Error("connection refused");
    };
    const l = await req(
      "POST",
      `/admin/process-demo/executions/${exec.id}/launch`,
      {},
    );
    expect(l.status).toBe(200);
    expect(l.body.execution.state).toBe("AGENT_NOT_STARTED");
    expect(l.body.launchError).toContain("connection refused");
    expect(l.body.session).toBeNull();
  });
});
