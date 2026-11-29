/**
 * SLICE-260-5 (MYPROJ-3185): economic model — versioned TaskEstimate
 * (money) + SliceEstimate (tokens), launch gate (D-260-15), fund
 * defaults, and the TaskEconomics projection (three economies kept
 * separate, D-260-16). AC matrix:
 *
 *   1. estimate frozen at start: launch without one → 409; a later
 *      edit lands as a NEW version, old rows stay in history
 *   2. fund without explicit obligations → defaults from the latest
 *      estimate's roleBudgets
 *   3. /tasks/:id/economics — payment/resource/performance reported
 *      side-by-side; actualPaid derives ONLY from CONFIRMED
 *      obligations; delta% = "N/A" on a zero estimate (landmine)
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

const SECRET = "whsec_test_2605e";
const CODER = `eip155:5042003:0x${"a".repeat(40)}:21`;
const REVIEWER = `eip155:5042003:0x${"c".repeat(40)}:22`;
const CODER_WALLET = `0x${"1".repeat(40)}`;
const REVIEWER_WALLET = `0x${"2".repeat(40)}`;
const SHA1 = "a".repeat(40);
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

const prEvent = (branch: string, sha: string) =>
  JSON.stringify({
    action: "opened",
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

/** Agents + repo + task (NO estimate — tests control it). */
async function setup(opts: { estimate?: boolean } = {}) {
  await req("POST", "/admin/process-demo/repositories", {
    repositoryId: REPO_ID,
    owner: "acme",
    name: "demo-repo",
  });
  for (const [agentId, provider, ghLogin, wallet] of [
    [CODER, "hermes", "hermes-bot", CODER_WALLET],
    [REVIEWER, "devin", "devin-bot", REVIEWER_WALLET],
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
  if (opts.estimate !== false) {
    const e = await estimate(task.id);
    expect(e.status).toBe(200);
  }
  return task;
}

const estimate = (taskId: string, over: Record<string, unknown> = {}) =>
  req("POST", `/admin/process-demo/tasks/${taskId}/estimate`, {
    total: "35",
    roleBudgets: { coder: "25", reviewer: "10" },
    includedReworkIterations: 3,
    ...over,
  });

async function assign(taskId: string, agentId: string, role: string) {
  const a = await req("POST", "/admin/process-demo/assignments", {
    taskId,
    agentId,
    role,
  });
  return a.body.execution;
}

/** Both execs RUNNING → PR + green CI@SHA1 → snapshot → REVIEW →
 *  approved review by devin-bot → verdict → coder ACCEPTED. */
async function toAccepted() {
  const task = await setup();
  const coder = await assign(task.id, CODER, "coder");
  const reviewer = await assign(task.id, REVIEWER, "reviewer");
  for (const e of [coder, reviewer]) {
    await req("POST", `/admin/process-demo/executions/${e.id}/launch`, {});
  }
  await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
  await gh(checkRunEvent(SHA1), "check_run");
  await req("POST", `/admin/process-demo/executions/${coder.id}/submissions`, {
    prNumber: 7,
    headSha: SHA1,
    baseSha: BASE_SHA,
  });
  await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
    to: "SUBMITTED",
  });
  await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
    to: "REVIEW",
  });
  await gh(reviewEvent("devin-bot", "approved", SHA1), "pull_request_review");
  const v = await req(
    "POST",
    `/admin/process-demo/executions/${coder.id}/verdict`,
    {},
  );
  expect(v.status).toBe(200);
  expect(v.body.verdict.decision).toBe("ACCEPTED");
  return { task, coder, reviewer };
}

beforeEach(async () => {
  NOW = 1_800_000_000_000;
  db = createDatabase({ enabled: false });
  registrations = createMemoryAgentRegistrationStore();
  const opStore = createMemoryOperatorStore();
  opKey = (await seedOperator(opStore, "PD Ops")).key;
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
      providers: {
        hermes: new FakeProviderAdapter("hermes"),
        devin: new FakeProviderAdapter("devin"),
      },
      escrow,
      verifier,
      now,
    }),
  );
});

// ─── AC-1: estimate frozen at start; edits version ────────────────

describe("AC-1 estimate freeze", () => {
  it("launch without TaskEstimate → 409 ESTIMATE_REQUIRED", async () => {
    const task = await setup({ estimate: false });
    const coder = await assign(task.id, CODER, "coder");
    const r = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/launch`,
      {},
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ESTIMATE_REQUIRED");
  });

  it("estimate revisions need a reason and land as new versions — v1 stays", async () => {
    const task = await setup();
    const again = await estimate(task.id, { total: "40" });
    expect(again.status).toBe(400); // no reason → rejected
    const v2 = await estimate(task.id, {
      total: "40",
      reason: "scope grew — second endpoint",
    });
    expect(v2.status).toBe(200);
    expect(v2.body.estimate.version).toBe(2);
    const hist = await req("GET", `/admin/process-demo/tasks/${task.id}/estimates`);
    expect(hist.body.versions).toHaveLength(2);
    expect(hist.body.versions[0].version).toBe(1);
    expect(hist.body.versions[0].total).toBe("35"); // v1 never rewrote
    expect(hist.body.current.version).toBe(2);
  });

  it("estimateAtLaunch reports the version live at first launch", async () => {
    const { task } = await toAccepted();
    const econ = await req(
      "GET",
      `/admin/process-demo/tasks/${task.id}/economics`,
    );
    expect(econ.body.payment.estimateAtLaunch).toBe(1);
  });
});

// ─── AC-2: fund defaults from estimate roleBudgets ────────────────

describe("AC-2 fund defaults", () => {
  it("fund without obligations → estimate budgets; explicit wins", async () => {
    const task = await setup();
    const coder = await assign(task.id, CODER, "coder");
    const reviewer = await assign(task.id, REVIEWER, "reviewer");
    for (const e of [coder, reviewer]) {
      await req("POST", `/admin/process-demo/executions/${e.id}/launch`, {});
    }
    const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    expect(f.status).toBe(200);
    const amounts = Object.fromEntries(
      f.body.obligations.map((o: { role: string; amount: string }) => [
        o.role,
        o.amount,
      ]),
    );
    expect(amounts).toEqual({ coder: "25", reviewer: "10" });
    // Explicit override is the operator's call — delta surfaces it.
    const task2 = await setup();
    const c2 = await assign(task2.id, CODER, "coder");
    const r2 = await assign(task2.id, REVIEWER, "reviewer");
    for (const e of [c2, r2]) {
      await req("POST", `/admin/process-demo/executions/${e.id}/launch`, {});
    }
    const f2 = await req("POST", `/admin/process-demo/tasks/${task2.id}/fund`, {
      obligations: [{ role: "coder", amount: "9" }],
    });
    expect(f2.status).toBe(200);
    expect(f2.body.obligations[0].amount).toBe("9");
  });

  it("fund without obligations AND without estimate → 409", async () => {
    const task = await setup({ estimate: false });
    await assign(task.id, CODER, "coder");
    const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    expect(f.status).toBe(409);
    expect(f.body.code).toBe("ESTIMATE_REQUIRED");
  });
});

// ─── AC-3: TaskEconomics — three economies separate ───────────────

describe("AC-3 economics projection", () => {
  it("payment/resource/performance side by side; actualPaid from CONFIRMED only", async () => {
    const { task } = await toAccepted();
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s.status).toBe(200);

    const econ = await req(
      "GET",
      `/admin/process-demo/tasks/${task.id}/economics`,
    );
    expect(econ.status).toBe(200);
    const { payment, resource, performance } = econ.body;
    expect(payment.estimated.total).toBe("35");
    expect(payment.actualPaid).toBe("35");
    expect(payment.settled).toBe("35");
    expect(payment.escrowed).toBe("0");
    expect(payment.refunded).toBe("0");
    expect(payment.delta).toBe("0");
    expect(payment.deltaPct).toBe("0.00%");
    // Resource section exists but does NOT leak into payment fields.
    expect(resource.executions).toHaveLength(2);
    expect(resource.executions[0].usage.usedTokens).toBe(0);
    expect(resource.executions[0].budgetSignal).toBe("NO_ESTIMATE");
    expect(payment).not.toHaveProperty("tokensUsed");
    // Performance: rework budget visible, none consumed.
    expect(performance.rework.includedReworkIterations).toBe(3);
    expect(performance.rework.reworksUsed).toBe(0);
  });

  it("estimate=0 → deltaPct 'N/A' (never divide by zero)", async () => {
    const task = await setup({ estimate: false });
    const z = await estimate(task.id, {
      total: "0",
      roleBudgets: { coder: "0", reviewer: "0" },
      includedReworkIterations: 0,
    });
    expect(z.status).toBe(200);
    const econ = await req(
      "GET",
      `/admin/process-demo/tasks/${task.id}/economics`,
    );
    expect(econ.body.payment.deltaPct).toBe("N/A");
  });

  it("reclaim moves money to refunded, never to settled", async () => {
    const { task } = await toAccepted();
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    const rec = await req(
      "POST",
      `/admin/process-demo/tasks/${task.id}/reclaim`,
      { role: "reviewer" },
    );
    // Reviewer hold is unapproved → reclaimable.
    expect(rec.status).toBe(200);
    const econ = await req(
      "GET",
      `/admin/process-demo/tasks/${task.id}/economics`,
    );
    expect(econ.body.payment.refunded).toBe("10");
    expect(econ.body.payment.settled).toBe("0");
    expect(econ.body.payment.actualPaid).toBe("0");
    expect(econ.body.payment.delta).toBe("-35");
  });
});
