/**
 * SLICE-260-4 (MYPROJ-3184): escrow settlement — fund → settle →
 * reconcile → reclaim. AC matrix:
 *
 *   1. coder obligation releases ONLY post-acceptance
 *      (FINAL_ACCEPTANCE); reviewer obligation releases on the
 *      completed review assignment (REVIEW_COMPLETED) — including a
 *      changes-requested verdict (D-260-12)
 *   2. task rollup PARTIALLY_SETTLED until ALL obligations confirm —
 *      never SETTLED on a single receipt (r2)
 *   3. settle/replay/webhook-redelivery never double-pays (G14/G30)
 *   4. verifier is never payable in v1
 *   5. reconcile derives status from chain facts — RPC-down is
 *      UNVERIFIED, ledger/chain divergence INCONSISTENT
 *   6. reclaim only via the contract lifecycle — blocked post-approve
 *   7. unconfigured escrow seam → 503, never a fake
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
import { obligationJobRef } from "../../src/server/lib/process-demo/settlement-contracts";
import {
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const SECRET = "whsec_test_2604s";
const CODER = `eip155:5042003:0x${"a".repeat(40)}:11`;
const REVIEWER = `eip155:5042003:0x${"c".repeat(40)}:12`;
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

const checkRunEvent = (sha: string, conclusion = "success") =>
  JSON.stringify({
    action: "completed",
    check_run: {
      id: 424242,
      name: "build",
      head_sha: sha,
      status: "completed",
      conclusion,
      pull_requests: [{ number: 7 }],
    },
    repository: REPO,
    sender: { login: "github-actions[bot]" },
  });

const reviewEvent = (state: string, commitId: string) =>
  JSON.stringify({
    action: "submitted",
    review: {
      id: 777001,
      state,
      commit_id: commitId,
      user: { login: "devin-bot" },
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
    sender: { login: "devin-bot" },
  });

/** Task + coder/reviewer execs, funded, in REVIEW — verdict pending. */
async function toVerdictPoint(reviewState = "approved") {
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
  // S5: money estimate is required before any launch (D-260-15).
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
  for (const e of [coder, reviewer]) {
    await req("POST", `/admin/process-demo/executions/${e.id}/launch`, {});
  }
  const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
    obligations: [
      { role: "coder", amount: "25" },
      { role: "reviewer", amount: "10" },
    ],
  });
  expect(f.status).toBe(200);
  await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
  await gh(checkRunEvent(SHA1), "check_run");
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
  await gh(reviewEvent(reviewState, SHA1), "pull_request_review");
  return { task, coder, reviewer };
}

async function econEvents(execId: string) {
  await new Promise((r) => setTimeout(r, 10));
  return db.econLedger.listBySourceId("process_demo", execId);
}

beforeEach(async () => {
  NOW = 1_800_000_000_000;
  db = createDatabase({ enabled: false });
  registrations = createMemoryAgentRegistrationStore();
  const opStore = createMemoryOperatorStore();
  opKey = (await seedOperator(opStore, "PD Ops")).key;
  escrow = new FakeEscrowAdapter("fake-escrow", undefined, () =>
    Math.floor(NOW / 1000),
  );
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

// ─── AC-1: conditions gate release ────────────────────────────────

describe("AC-1 release conditions", () => {
  it("fund creates per-role obligations + on-chain holds", async () => {
    const { task } = await toVerdictPoint();
    const obs = (
      await req("GET", `/admin/process-demo/tasks/${task.id}/settlement`)
    ).body.obligations;
    expect(obs).toHaveLength(2);
    const coder = obs.find((o: { role: string }) => o.role === "coder");
    const reviewer = obs.find((o: { role: string }) => o.role === "reviewer");
    expect(coder.condition).toBe("FINAL_ACCEPTANCE");
    expect(reviewer.condition).toBe("REVIEW_COMPLETED");
    expect(coder.recipientWallet).toBe(CODER_WALLET);
    expect(reviewer.recipientWallet).toBe(REVIEWER_WALLET);
    expect(coder.correlationId).toBe(reviewer.correlationId);
    expect(coder.jobRef).toBe(obligationJobRef(task.id, "coder"));
    expect(escrow.holds.get(coder.jobRef)!.state).toBe("held");
    expect(escrow.holds.get(reviewer.jobRef)!.claimer).toBe(REVIEWER_WALLET);
  });

  it("settle before verdict → CONDITION_NOT_MET, zero chain writes", async () => {
    const { task } = await toVerdictPoint();
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s.status).toBe(200);
    for (const r of s.body.results) {
      expect(r.skipped).toMatch(/^CONDITION_NOT_MET/);
    }
    expect(escrow.calls.filter((c) => c.startsWith("release"))).toHaveLength(0);
    expect(escrow.calls.filter((c) => c.startsWith("approveRelease"))).toHaveLength(0);
  });

  it("acceptance → settle pays coder AND reviewer (completed review)", async () => {
    const { task, coder, reviewer } = await toVerdictPoint();
    await req("POST", `/admin/process-demo/executions/${coder.id}/verdict`, {});
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s.status).toBe(200);
    for (const r of s.body.results) expect(r.status).toBe("CONFIRMED");
    expect(escrow.calls.filter((c) => c.startsWith("release"))).toHaveLength(2);
    const t = await req("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("SETTLED");
    // `pay` events — one per participant stream; counterparty is the
    // agent, amountUsdc the snapshot, payload the strict pay schema.
    const coderPay = (await econEvents(coder.id)).find((e) => e.event.kind === "pay");
    const revPay = (await econEvents(reviewer.id)).find((e) => e.event.kind === "pay");
    expect(coderPay).toBeTruthy();
    expect(revPay).toBeTruthy();
    expect(coderPay!.event.counterparty).toBe(CODER);
    expect(revPay!.event.counterparty).toBe(REVIEWER);
    expect(coderPay!.event.amountUsdc).toBe("25");
    expect(
      (coderPay!.event.payload as { rail: string }).rail,
    ).toBe("escrow");
    expect(
      (coderPay!.event.payload as { jobId: string }).jobId,
    ).toBe(obligationJobRef(task.id, "coder"));
  });

  it("changes-requested verdict → reviewer obligation STILL settles (D-260-12)", async () => {
    const { task, coder } = await toVerdictPoint("changes_requested");
    await req("POST", `/admin/process-demo/executions/${coder.id}/verdict`, {});
    // Coder is HOLD → coder leg unmet; reviewer leg must still pay.
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    const coderRes = s.body.results.find(
      (r: { role: string }) => r.role === "coder",
    );
    const revRes = s.body.results.find(
      (r: { role: string }) => r.role === "reviewer",
    );
    expect(coderRes.skipped).toMatch(/^CONDITION_NOT_MET/);
    expect(revRes.status).toBe("CONFIRMED");
    const t = await req("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("HOLD"); // coder HOLD → task HOLD
  });
});

// ─── AC-2/3: partial settlement + idempotent replay ───────────────

describe("AC-2/3 partial + idempotent", () => {
  it("one confirmed leg → PARTIALLY_SETTLED, never SETTLED", async () => {
    const { task, coder } = await toVerdictPoint();
    await req("POST", `/admin/process-demo/executions/${coder.id}/verdict`, {});
    // Reviewer's release reverts on-chain → its leg diverges.
    const reviewerJob = obligationJobRef(task.id, "reviewer");
    const origRelease = escrow.release.bind(escrow);
    escrow.release = async (i) =>
      i.jobRef === reviewerJob
        ? Promise.reject(new Error("release reverted"))
        : origRelease(i);
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s.status).toBe(200);
    expect(
      s.body.results.find((r: { role: string }) => r.role === "coder").status,
    ).toBe("CONFIRMED");
    expect(
      s.body.results.find((r: { role: string }) => r.role === "reviewer").error,
    ).toContain("reverted");
    const t = await req("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("PARTIALLY_SETTLED");
    // Fix the chain → settle resumes the reviewer leg → SETTLED.
    escrow.release = origRelease;
    const s2 = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s2.body.results.every((r: { status: string }) => r.status === "CONFIRMED")).toBe(true);
    const t2 = await req("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t2.body.task.status).toBe("SETTLED");
  });

  it("settle replay: CONFIRMED legs short-circuit, pay emits once", async () => {
    const { task, coder } = await toVerdictPoint();
    await req("POST", `/admin/process-demo/executions/${coder.id}/verdict`, {});
    await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    const releasesBefore = escrow.calls.filter((c) =>
      c.startsWith("release"),
    ).length;
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    for (const r of s.body.results) expect(r.skipped).toBe("TERMINAL");
    expect(
      escrow.calls.filter((c) => c.startsWith("release")).length,
    ).toBe(releasesBefore);
    const pays = (await econEvents(coder.id)).filter(
      (e) => e.event.kind === "pay",
    );
    expect(pays).toHaveLength(1);
  });

  it("fund replay: same input idempotent; different terms → 409", async () => {
    const { task } = await toVerdictPoint();
    const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [
        { role: "coder", amount: "25" },
        { role: "reviewer", amount: "10" },
      ],
    });
    expect(f.status).toBe(200);
    expect(f.body.obligations).toHaveLength(2);
    expect(
      escrow.calls.filter((c) => c.startsWith("deposit")).length,
    ).toBe(2); // no second deposits — slots already held
    const bad = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [{ role: "coder", amount: "99" }],
    });
    expect(bad.status).toBe(409);
  });
});

// ─── AC-4/5/6/7: verifier unpaid, reconcile, reclaim, unconfigured ─

describe("AC-4 verifier unpaid + AC-5/6 chain truth", () => {
  it("verifier role is never payable", async () => {
    const { task } = await toVerdictPoint();
    const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [{ role: "verifier", amount: "5" }],
    });
    expect(f.status).toBe(400);
  });

  it("receipt RPC-down → UNVERIFIED; unrecorded chain release → INCONSISTENT", async () => {
    const { task, coder } = await toVerdictPoint();
    await req("POST", `/admin/process-demo/executions/${coder.id}/verdict`, {});
    // RPC down at receipt read (adapter returns null) → settle leaves
    // UNVERIFIED, never a fabricated "failed".
    const origReceipt = escrow.receipt.bind(escrow);
    escrow.receipt = async () => null;
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(
      s.body.results.every(
        (r: { status: string }) => r.status === "UNVERIFIED",
      ),
    ).toBe(true);
    // Chain healed → reconcile re-derives CONFIRMED.
    escrow.receipt = origReceipt;
    const rec = await req(
      "POST",
      `/admin/process-demo/tasks/${task.id}/reconcile`,
      {},
    );
    expect(
      rec.body.obligations.every(
        (o: { status: string }) => o.status === "CONFIRMED",
      ),
    ).toBe(true);
    // Divergence: someone releases on-chain bypassing the ledger.
    const task2 = await toVerdictPoint();
    const job = obligationJobRef(task2.task.id, "coder");
    escrow.holds.set(job, {
      state: "released",
      approved: true,
      claimer: CODER_WALLET,
      amountAtomic: "25000000",
    });
    const rec2 = await req(
      "POST",
      `/admin/process-demo/tasks/${task2.task.id}/reconcile`,
      {},
    );
    expect(
      rec2.body.obligations.find(
        (o: { role: string }) => o.role === "coder",
      ).status,
    ).toBe("INCONSISTENT");
  });

  it("reclaim frees a held deposit; post-approve reclaim → 409", async () => {
    const { task } = await toVerdictPoint();
    const coderJob = obligationJobRef(task.id, "coder");
    // S8: pre-timeout reclaim surfaces the contract rule honestly.
    const early = await req("POST", `/admin/process-demo/tasks/${task.id}/reclaim`, {
      role: "coder",
    });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe("RECLAIM_NOT_TIMED_OUT");
    // Timeout elapsed → held + unapproved → contract lifecycle reclaim works.
    escrow.holds.set(coderJob, { ...escrow.holds.get(coderJob)!, timeoutAt: 0 });
    const rc = await req("POST", `/admin/process-demo/tasks/${task.id}/reclaim`, {
      role: "coder",
    });
    expect(rc.status).toBe(200);
    expect(rc.body.obligation.status).toBe("RECLAIMED");
    expect(
      escrow.holds.get(obligationJobRef(task.id, "coder"))!.state,
    ).toBe("reclaimed");
    // Approve the reviewer's hold → reclaim is permanently blocked.
    const { coder: coder2, task: task2 } = await toVerdictPoint();
    await req(
      "POST",
      `/admin/process-demo/executions/${coder2.id}/verdict`,
      {},
    ); // coder2 verdict outcome is irrelevant — the approve below is the fact
    const revJob = obligationJobRef(task2.id, "reviewer");
    await escrow.approveRelease({ jobRef: revJob });
    const blocked = await req(
      "POST",
      `/admin/process-demo/tasks/${task2.id}/reclaim`,
      { role: "reviewer" },
    );
    expect(blocked.status).toBe(409);
  });

  it("unconfigured escrow → 503 ESCROW_UNCONFIGURED", async () => {
    const bare = new Hono();
    const opStore = createMemoryOperatorStore();
    const key = (await seedOperator(opStore, "PD Ops")).key;
    bare.route(
      "/",
      createProcessDemoRoutes({
        getDb: () => db,
        operatorStore: opStore,
        registrations,
        providers: { hermes: new FakeProviderAdapter("hermes") },
        escrow: null,
        verifier: new FakeVerifierAdapter(),
        now,
      }),
    );
    const res = await bare.fetch(
      new Request("http://localhost/admin/process-demo/tasks/x/fund", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-admin-key": key,
        },
        body: JSON.stringify({ obligations: [{ role: "coder", amount: "5" }] }),
      }),
    );
    expect(res.status).toBe(503);
    expect((await res.json() as { code: string }).code).toBe(
      "ESCROW_UNCONFIGURED",
    );
  });
});
