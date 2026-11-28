/**
 * SLICE-260-6 (MYPROJ-3186): public read model + /api/demo/* —
 * whitelist (O5), ETag/304 snapshot consistency, aggregate honesty
 * (G23/G24), three separate status axes, anon rate limiting.
 *
 * AC matrix:
 *   1. every response matches the whitelist — a recursive key scan
 *      finds NO internal fields (operator principals, session refs,
 *      payload blobs, key material)
 *   2. ETag+304 correct; a response never mixes two moments in time
 *   3. project aggregate == Σ task-level records; per-agent ==
 *      payout records (reconcile endpoint = the machine check)
 *   4. execution / verification / settlement axes stay separate
 *   5. anon polling rate-limits; poll_after_seconds contract present
 *   6. PARTIALLY_SETTLED renders honestly (half-paid ≠ paid)
 *   7. showcase = canonical run (pinned or latest-task fallback)
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";

import { createProcessDemoRoutes } from "../../src/server/routes/process-demo";
import { createProcessDemoPublicRoutes } from "../../src/server/routes/process-demo/public";
import { createMemoryAgentRegistrationStore } from "../../src/server/lib/agent-registration/store";
import { executionBranch } from "../../src/server/lib/process-demo/evidence-contracts";
import { FakeProviderAdapter } from "../../src/server/lib/process-demo/providers";
import {
  FakeEscrowAdapter,
  FakeVerifierAdapter,
} from "../../src/server/lib/process-demo/settlement-fakes";
import { obligationJobRef } from "../../src/server/lib/process-demo/settlement-contracts";
import {
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const SECRET = "whsec_test_2606";
const CODER = `eip155:5042003:0x${"a".repeat(40)}:21`;
const REVIEWER = `eip155:5042003:0x${"c".repeat(40)}:22`;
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

/** Internal fields that must NEVER reach the public surface (O5). */
const BANNED_KEYS = new Set([
  "payload",
  "payloadHash",
  "sessionRef",
  "keyHash",
  "registryTx",
  "registryAddress",
  "assignedBy",
  "recordedBy",
  "decidedBy",
  "createdBy",
  "classifiedBy",
  "idempotencyKey",
  "deliveryId",
  "dedupeKey",
  "webhookSecret",
  "operatorStore",
  "spec",
  "verifierAssignmentId",
]);

function assertWhitelisted(node: unknown, path = "$") {
  if (Array.isArray(node)) {
    node.forEach((v, i) => assertWhitelisted(v, `${path}[${i}]`));
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      expect(BANNED_KEYS.has(k), `banned key ${path}.${k}`).toBe(false);
      assertWhitelisted(v, `${path}.${k}`);
    }
  }
}

let NOW = 1_800_000_000_000;
const now = () => NOW;

let db: Database;
let app: Hono;
let opKey: string;
let escrow: FakeEscrowAdapter;
let registrations: ReturnType<typeof createMemoryAgentRegistrationStore>;

const sign = (body: string) =>
  `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;

async function req(
  method: string,
  path: string,
  body?: unknown,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json", "x-admin-key": opKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  let json = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    json = (await res.json()) as any;
  } catch {
    /* 304 / empty */
  }
  return { status: res.status, body: json, headers: res.headers };
}

/** Public GET — no admin key (the surface is anonymous). */
const pub = (path: string) => req("GET", path, undefined);

async function pubRaw(path: string, ifNoneMatch?: string) {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : {},
    }),
  );
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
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

const reviewEvent = (login: string, state: string, commitId: string) =>
  JSON.stringify({
    action: "submitted",
    review: {
      id: 777001,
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
    await req("POST", "/admin/process-demo/agents", {
      agentId,
      provider,
      githubIdentity: ghLogin,
      payoutWallet: wallet,
    });
  }
  const t = await req("POST", "/admin/process-demo/tasks", {
    projectId: "demo-1",
    title: "Fix the off-by-one",
    spec: { repositoryId: REPO_ID, instructions: { goal: "off-by-one" } },
  });
  const task = t.body.task;
  await req("POST", `/admin/process-demo/tasks/${task.id}/estimate`, {
    total: "35",
    roleBudgets: { coder: "25", reviewer: "10" },
    includedReworkIterations: 3,
  });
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
  return { task, coder, reviewer };
}

async function launchBoth(coderId: string, reviewerId: string) {
  for (const id of [coderId, reviewerId]) {
    await req("POST", `/admin/process-demo/executions/${id}/launch`, {});
  }
}

/** Fully-accepted task: evidence + verdict; optionally fund+settle. */
async function toAccepted(opts: { settle?: boolean } = {}) {
  const { task, coder, reviewer } = await setup();
  await launchBoth(coder.id, reviewer.id);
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
  expect(v.body.verdict.decision).toBe("ACCEPTED");
  if (opts.settle) {
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    const s = await req(
      "POST",
      `/admin/process-demo/tasks/${task.id}/settle`,
      {},
    );
    expect(s.status).toBe(200);
  }
  return { task, coder, reviewer };
}

beforeEach(async () => {
  NOW = 1_800_000_000_000;
  db = createDatabase({ enabled: false });
  registrations = createMemoryAgentRegistrationStore();
  const opStore = createMemoryOperatorStore();
  opKey = (await seedOperator(opStore, "PD Ops")).key;
  escrow = new FakeEscrowAdapter();
  const shared = {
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
    verifier: new FakeVerifierAdapter(),
    now,
  };
  app = new Hono();
  app.route("/", createProcessDemoRoutes(shared));
  app.route(
    "/",
    createProcessDemoPublicRoutes({ ...shared, demoRateLimitMax: 1000 }),
  );
});

// ─── AC-1: whitelist / leak test ─────────────────────────────────

describe("AC-1 whitelist", () => {
  it("no internal field reaches any public endpoint", async () => {
    await toAccepted({ settle: true });
    for (const p of [
      "/api/demo/tasks",
      "/api/demo/tasks/" + (await lastTaskId()),
      "/api/demo/project",
      "/api/demo/agents",
      "/api/demo/showcase",
    ]) {
      const r = await pub(p);
      expect(r.status).toBe(200);
      assertWhitelisted(r.body, p);
      // Operator key + webhook secret values never appear either.
      expect(JSON.stringify(r.body)).not.toContain(opKey);
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
    }
  });

  it("POST/PUT/DELETE on the public surface → 404/405 (GET-only)", async () => {
    await setup();
    for (const m of ["POST", "PUT", "DELETE"]) {
      const res = await app.fetch(
        new Request("http://localhost/api/demo/tasks", { method: m }),
      );
      expect([404, 405]).toContain(res.status);
    }
  });
});

// ─── AC-2: ETag/304 + snapshot consistency ───────────────────────

describe("AC-2 ETag/304", () => {
  it("same projection → 304; a source change → new ETag + 200", async () => {
    const { task, coder } = await setup();
    const r1 = await pubRaw(`/api/demo/tasks/${task.id}`);
    expect(r1.status).toBe(200);
    const etag1 = r1.headers.get("etag");
    expect(etag1).toMatch(/^"pdemo-[0-9a-f]{24}"$/);
    expect(
      JSON.parse(r1.text).meta.pollAfterSeconds,
    ).toBeGreaterThan(0);

    const r2 = await pubRaw(`/api/demo/tasks/${task.id}`, etag1!);
    expect(r2.status).toBe(304);
    expect(r2.text).toBe("");

    // A write lands → the SAME url re-projects → new ETag.
    await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/launch`,
      {},
    );
    const r3 = await pubRaw(`/api/demo/tasks/${task.id}`, etag1!);
    expect(r3.status).toBe(200);
    expect(r3.headers.get("etag")).not.toBe(etag1);
    // The fresh body is internally consistent: exec RUNNING + the
    // launch already on the timeline — never half-old/half-new.
    const view = JSON.parse(r3.text).task;
    const coderView = view.executions.find(
      (e: { role: string }) => e.role === "coder",
    );
    expect(coderView.state).toBe("RUNNING");
    expect(
      view.timeline.some(
        (t: { kind: string }) => t.kind === "launched",
      ),
    ).toBe(true);
  });
});

// ─── AC-3+6: aggregates + honest partial settlement ─────────────

describe("AC-3 aggregates", () => {
  it("settled task: project Σ == task rows; agent cards == payouts; reconcile ok", async () => {
    const { task } = await toAccepted({ settle: true });
    const p = await pub("/api/demo/project");
    expect(p.body.project.estimatedTotal).toBe("35");
    expect(p.body.project.settledTotal).toBe("35");
    expect(p.body.project.actualPaidTotal).toBe("35");
    expect(p.body.project.pendingTotal).toBe("0");
    expect(p.body.project.settledTasks).toBe(1);
    expect(p.body.project.tasks[0].taskId).toBe(task.id);
    expect(p.body.project.tasks[0].actualPaid).toBe("35");

    const a = await pub("/api/demo/agents");
    const coder = a.body.agents.find(
      (x: { agentId: string }) => x.agentId === CODER,
    );
    const reviewer = a.body.agents.find(
      (x: { agentId: string }) => x.agentId === REVIEWER,
    );
    expect(coder.earnings.settled).toBe("25");
    expect(coder.earnings.pending).toBe("0");
    expect(reviewer.earnings.settled).toBe("10");
    // Provenance card: badge ↔ provider ↔ gh ↔ wallet ↔ executions.
    expect(coder.provider).toBe("hermes");
    expect(coder.githubIdentity).toBe("hermes-bot");
    expect(coder.wallet).toBe(`0x${"1".repeat(40)}`);
    expect(coder.executions).toHaveLength(1);

    const rec = await req(
      "GET",
      "/admin/process-demo/demo/reconcile",
    );
    expect(rec.status).toBe(200);
    expect(rec.body.ok).toBe(true);
    expect(
      rec.body.checks.every((c: { match: boolean }) => c.match),
    ).toBe(true);
  });

  it("PARTIALLY_SETTLED renders honestly — half-paid ≠ paid", async () => {
    // Reviewer never concludes → only coder's obligation settles.
    const { task, coder, reviewer } = await setup();
    await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/launch`,
      {},
    );
    await req(
      "POST",
      `/admin/process-demo/executions/${reviewer.id}/launch`,
      {},
    );
    await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
    await gh(checkRunEvent(SHA1), "check_run");
    await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/submissions`,
      { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
    );
    for (const to of ["SUBMITTED", "REVIEW"]) {
      await req(
        "POST",
        `/admin/process-demo/executions/${coder.id}/transition`,
        { to },
      );
    }
    await gh(
      reviewEvent("devin-bot", "approved", SHA1),
      "pull_request_review",
    );
    await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    // The substantive review already closed the reviewer assignment —
    // a real partial needs a leg that diverges on-chain.
    const reviewerJob = obligationJobRef(task.id, "reviewer");
    const origRelease = escrow.release.bind(escrow);
    escrow.release = async (i) =>
      i.jobRef === reviewerJob
        ? Promise.reject(new Error("release reverted"))
        : origRelease(i);
    await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    escrow.release = origRelease;
    const v = await pub(`/api/demo/tasks/${task.id}`);
    expect(v.body.task.status).toBe("PARTIALLY_SETTLED");
    expect(v.body.task.settlement.state).toBe("partially_settled");
    expect(v.body.task.economics.actualPaid).toBe("25");
    const pr = await pub("/api/demo/project");
    expect(pr.body.project.partiallySettledTasks).toBe(1);
    expect(pr.body.project.settledTotal).toBe("25");
    expect(pr.body.project.pendingTotal).toBe("10");
  });
});

// ─── AC-4: three axes stay separate ──────────────────────────────

describe("AC-4 three axes", () => {
  it("funded-but-unsettled: exec ACCEPTED + verdict accepted + settlement funded", async () => {
    const { task } = await toAccepted(); // verdict only — no fund
    const v = await pub(`/api/demo/tasks/${task.id}`);
    const coder = v.body.task.executions.find(
      (e: { role: string }) => e.role === "coder",
    );
    expect(coder.state).toBe("ACCEPTED"); // execution axis
    expect(v.body.task.verification.state).toBe("accepted"); // verdict
    expect(v.body.task.settlement.state).toBe("not_funded"); // money
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {});
    const v2 = await pub(`/api/demo/tasks/${task.id}`);
    expect(v2.body.task.verification.state).toBe("accepted");
    expect(v2.body.task.settlement.state).toBe("funded");
    expect(v2.body.task.economics.actualPaid).toBe("0"); // honest
  });
});

// ─── AC-5: rate limit + polling contract ─────────────────────────

describe("AC-5 rate limit", () => {
  it("anon polling past the cap → 429", async () => {
    const opStore = createMemoryOperatorStore();
    const key = (await seedOperator(opStore, "PD Ops")).key;
    const limited = new Hono();
    limited.route(
      "/",
      createProcessDemoPublicRoutes({
        getDb: () => db,
        operatorStore: opStore,
        demoRateLimitMax: 3,
        now,
      }),
    );
    void key;
    for (let i = 0; i < 3; i++) {
      const res = await limited.fetch(
        new Request("http://localhost/api/demo/project"),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-limit")).toBe("3");
    }
    const res = await limited.fetch(
      new Request("http://localhost/api/demo/project"),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });
});

// ─── AC-7: showcase ──────────────────────────────────────────────

describe("AC-7 showcase", () => {
  it("canonical pin wins; absent → latest task; empty → honest null", async () => {
    const { task } = await toAccepted();
    const withCanon = new Hono();
    withCanon.route(
      "/",
      createProcessDemoPublicRoutes({
        getDb: () => db,
        showcaseTaskId: task.id,
        demoRateLimitMax: 1000,
        now,
      }),
    );
    const res = await withCanon.fetch(
      new Request("http://localhost/api/demo/showcase"),
    );
    const body = await res.json();
    expect(body.showcase.canonical).toBe(true);
    expect(body.showcase.taskId).toBe(task.id);
    expect(body.showcase.view.timeline.length).toBeGreaterThan(0);

    const latest = await pub("/api/demo/showcase");
    expect(latest.body.showcase.canonical).toBe(false);
    expect(latest.body.showcase.taskId).toBe(task.id);

    const empty = new Hono();
    empty.route(
      "/",
      createProcessDemoPublicRoutes({
        getDb: () => createDatabase({ enabled: false }),
        demoRateLimitMax: 1000,
      }),
    );
    const r3 = await empty.fetch(
      new Request("http://localhost/api/demo/showcase"),
    );
    expect((await r3.json()).showcase.view).toBeNull();
  });
});

// ─── timeline completeness ───────────────────────────────────────

describe("timeline", () => {
  it("accepted task emits the full spine: assign→launch→submit→evidence→verdict→settlement", async () => {
    const { task } = await toAccepted({ settle: true });
    const v = await pub(`/api/demo/tasks/${task.id}`);
    const kinds = new Set(
      v.body.task.timeline.map((t: { kind: string }) => t.kind),
    );
    for (const k of [
      "assigned",
      "launched",
      "submitted",
      "evidence",
      "verdict",
      "funded",
      "released",
      "state",
    ]) {
      expect(kinds.has(k), `timeline missing ${k}`).toBe(true);
    }
    const ats = v.body.task.timeline.map((t: { at: number }) => t.at);
    expect([...ats].sort((a, b) => a - b)).toEqual(ats); // sorted
  });
});

async function lastTaskId(): Promise<string> {
  const r = await req("GET", "/admin/process-demo/tasks");
  return r.body.tasks.at(-1).id;
}
