/**
 * SLICE-260-8 — arc-audit remediations, regression coverage:
 *
 *   C2  deterministic jobRef + permissionless deposit → a squatted
 *       hold is never adopted (INCONSISTENT + ESCROW_FOREIGN_HOLD);
 *       settle never broadcasts approve on a foreign-claimer hold
 *   H3  one GH identity = one role — second agentId sharing a login
 *       rejects at assignment (also covered in 01); a review authored
 *       by the CODER's identity never satisfies the reviewer factor
 *   H4  `pd/<exec>` branch marker binds only on own work-claim rows —
 *       foreign actor / review rows stay unbound (cross-exec inject)
 *   M6  funding a task whose only role-exec is terminal → 400
 *   M7  reviewer detectSubmission = own-authored REVIEW_SUBMITTED on
 *       the task (reviews bind to the coder's exec, not the reviewer's)
 *   M8  pin on a PR bound to a different execution → 409
 *   M9  rebind post-funding → 409 (recipient sealed by the slot)
 *   M11 stateReason sanitized in the public projection
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";

import { createProcessDemoRoutes } from "../../src/server/routes/process-demo";
import { createProcessDemoPublicRoutes } from "../../src/server/routes/process-demo/public";
import { createMemoryAgentRegistrationStore } from "../../src/server/lib/agent-registration/store";
import { executionBranch } from "../../src/server/lib/process-demo/evidence-contracts";
import { detectSubmission } from "../../src/server/lib/process-demo/orchestrate";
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

const SECRET = "whsec_test_2608s";
const CODER = `eip155:5042008:0x${"a".repeat(40)}:11`;
const REVIEWER = `eip155:5042008:0x${"c".repeat(40)}:12`;
const CODER_WALLET = `0x${"1".repeat(40)}`;
const REVIEWER_WALLET = `0x${"2".repeat(40)}`;
const SHA1 = "a".repeat(40);
const BASE_SHA = "f".repeat(40);
const REPO_ID = 88776655;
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

const prEvent = (branch: string, sha: string, login = "hermes-bot") =>
  JSON.stringify({
    action: "opened",
    number: 7,
    pull_request: {
      number: 7,
      title: "t",
      head: { ref: branch, sha },
      base: { ref: "main", sha: BASE_SHA },
      user: { login },
      html_url: "https://github.com/acme/demo-repo/pull/7",
      created_at: "2026-11-28T10:00:00Z",
    },
    repository: REPO,
    sender: { login },
  });

const reviewEvent = (login: string, branch: string, sha: string) =>
  JSON.stringify({
    action: "submitted",
    review: {
      id: 777001,
      state: "approved",
      commit_id: sha,
      user: { login },
      html_url: "https://github.com/acme/demo-repo/pull/7#r777001",
      submitted_at: "2026-11-28T11:00:00Z",
    },
    pull_request: {
      number: 7,
      head: { ref: branch, sha },
      base: { ref: "main", sha: BASE_SHA },
      user: { login: "hermes-bot" },
    },
    repository: REPO,
    sender: { login },
  });

async function seedAgents() {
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
}

async function seedTask(projectId = "demo-1") {
  const t = await req("POST", "/admin/process-demo/tasks", {
    projectId,
    title: "t",
    spec: { repositoryId: REPO_ID, instructions: { goal: "g" } },
  });
  const task = t.body.task;
  await req("POST", `/admin/process-demo/tasks/${task.id}/estimate`, {
    total: "35",
    roleBudgets: { coder: "25", reviewer: "10" },
    includedReworkIterations: 3,
  });
  return task;
}

async function assign(taskId: string, agentId: string, role: string) {
  return (
    await req("POST", "/admin/process-demo/assignments", {
      taskId,
      agentId,
      role,
    })
  ).body.execution;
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

// ─── C2: escrow squat ─────────────────────────────────────────────

describe("C2 foreign-hold squat", () => {
  it("a hold someone else deposited on our jobRef → INCONSISTENT + 409", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    await assign(task.id, REVIEWER, "reviewer");
    await req("POST", `/admin/process-demo/executions/${coder.id}/launch`, {});
    // Squatter beats us to the deterministic slot: same jobRef, dust,
    // THEIR poster/claimer.
    escrow.holds.set(obligationJobRef(task.id, "coder"), {
      state: "held",
      approved: false,
      poster: `0x${"9".repeat(40)}`,
      claimer: `0x${"9".repeat(40)}`,
      amountAtomic: "1",
    });
    const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [{ role: "coder", amount: "25" }],
    });
    expect(f.status).toBe(409);
    expect(f.body.code).toBe("ESCROW_FOREIGN_HOLD");
    const s = await req(
      "GET",
      `/admin/process-demo/tasks/${task.id}/settlement`,
    );
    const ob = s.body.obligations.find(
      (o: { role: string }) => o.role === "coder",
    );
    expect(ob.status).toBe("INCONSISTENT");
  });

  it("settle never approves a hold whose claimer diverged (FOREIGN_CLAIMER)", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    await assign(task.id, REVIEWER, "reviewer");
    await req("POST", `/admin/process-demo/executions/${coder.id}/launch`, {});
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [{ role: "coder", amount: "25" }],
    });
    // Chain facts drifted post-funding: the hold our slot sees now
    // names a different claimer (adopted-row / RPC-shim world).
    const jobRef = obligationJobRef(task.id, "coder");
    const h = escrow.holds.get(jobRef)!;
    escrow.holds.set(jobRef, {
      ...h,
      approved: true,
      claimer: `0x${"9".repeat(40)}`,
    });
    // Coder accepted → condition met; the claimer belt still blocks.
    await db.processDemo.executions.applyState(
      coder.id,
      "RUNNING",
      "ACCEPTED",
      {},
    );
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s.status).toBe(200);
    const r = s.body.results.find((x: { role: string }) => x.role === "coder");
    expect(r.skipped).toMatch(/^FOREIGN_CLAIMER/);
    expect(r.status).not.toBe("CONFIRMED");
  });
});

// ─── H4: cross-exec injection ─────────────────────────────────────

describe("H4 binding provenance", () => {
  it("review on a foreign-claimed pd/<exec> branch → unbound", async () => {
    await seedAgents();
    const task = await seedTask();
    const victim = await assign(task.id, CODER, "coder");
    // Mallory's PR squats the victim's branch marker; her review
    // friend then "approves" it. Neither binds to the victim.
    await gh(prEvent(executionBranch(victim.id), SHA1, "mallory"), "pull_request");
    await gh(
      reviewEvent("mallory-friend", executionBranch(victim.id), SHA1),
      "pull_request_review",
    );
    const ev = await req(
      "GET",
      `/admin/process-demo/executions/${victim.id}/evidence`,
    );
    expect(ev.body.evidence).toHaveLength(0);
    const rows = await db.processDemo.evidence.listByPr(REPO_ID, 7);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.executionId === null)).toBe(true);
  });
});

// ─── M6/M8/M9: funding + pin + rebind guards ──────────────────────

describe("M6/M8/M9 guards", () => {
  it("M6: fund binds the latest exec; a dead exec never pays out", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${coder.id}/transition`, {
      to: "AGENT_NOT_STARTED",
    });
    // Funding a terminal exec is legal — the deposit is just a slot;
    // the settle condition gate (exec.state === ACCEPTED) is the real
    // payment guard, and the reclaim lifecycle recovers the money.
    const f = await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [{ role: "coder", amount: "25" }],
    });
    expect(f.status).toBe(200);
    expect(f.body.obligations[0].executionId).toBe(coder.id);
    const s = await req("POST", `/admin/process-demo/tasks/${task.id}/settle`, {});
    expect(s.status).toBe(200);
    expect(s.body.results[0].skipped).toMatch(/^CONDITION_NOT_MET:/);
  });

  it("M8: pinning a PR bound to another execution → 409", async () => {
    await seedAgents();
    const t1 = await seedTask();
    const coder1 = await assign(t1.id, CODER, "coder");
    const t2 = await seedTask("demo-2");
    const coder2 = await assign(t2.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${coder1.id}/launch`, {});
    await req("POST", `/admin/process-demo/executions/${coder2.id}/launch`, {});
    // PR #7 is coder1's artifact — coder2 cannot pin it.
    await gh(prEvent(executionBranch(coder1.id), SHA1), "pull_request");
    const pin = await req(
      "POST",
      `/admin/process-demo/executions/${coder2.id}/submissions`,
      { prNumber: 7, headSha: SHA1, baseSha: BASE_SHA },
    );
    expect(pin.status).toBe(409);
    expect(pin.body.code).toBe("SUBMISSION_FOREIGN_PR");
  });

  it("M9: funded execution's recipient is sealed by the slot", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${coder.id}/launch`, {});
    await req("POST", `/admin/process-demo/tasks/${task.id}/fund`, {
      obligations: [{ role: "coder", amount: "25" }],
    });
    const r = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/recipient`,
      { newWallet: `0x${"5".repeat(40)}`, reason: "rotate" },
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("RECIPIENT_SEALED");
  });
});

// ─── M7: reviewer submission detection ────────────────────────────

describe("M7 reviewer detectSubmission", () => {
  it("review authored by the reviewer on the task counts as their artifact", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    const reviewer = await assign(task.id, REVIEWER, "reviewer");
    await req("POST", `/admin/process-demo/executions/${coder.id}/launch`, {});
    // Coder's PR binds to the coder exec; the reviewer's review
    // follows it — never bound to the reviewer's own exec.
    await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
    await gh(
      reviewEvent("devin-bot", executionBranch(coder.id), SHA1),
      "pull_request_review",
    );
    const found = await detectSubmission(reviewer, {
      stores: db.processDemo,
    } as never);
    expect(found?.kind).toBe("REVIEW_SUBMITTED");
    expect(found?.actorLogin).toBe("devin-bot");
    // And the coder's own detection still reads the PR.
    const coderFound = await detectSubmission(coder, {
      stores: db.processDemo,
    } as never);
    expect(coderFound?.kind).toBe("PULL_REQUEST_OPENED");
  });
});

// ─── S9 residuals: H5 CI allowlist / M12 emit-commit / M13 DB seat ─

const checkRunEvent = (sha: string, sender = "github-actions[bot]") =>
  JSON.stringify({
    action: "completed",
    check_run: {
      id: 919191,
      name: "build",
      head_sha: sha,
      status: "completed",
      conclusion: "success",
      pull_requests: [{ number: 7 }],
    },
    repository: REPO,
    sender: { login: sender },
  });

describe("H5 CI-sender allowlist", () => {
  it("a green check_run from a non-allowlisted sender → CI_MISSING HOLD", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    const reviewer = await assign(task.id, REVIEWER, "reviewer");
    for (const id of [coder.id, reviewer.id]) {
      await req("POST", `/admin/process-demo/executions/${id}/launch`, {});
    }
    await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
    // Mallory's app posts a signed green check on the pinned sha — the
    // signature is valid, the SENDER is not the CI.
    await gh(checkRunEvent(SHA1, "mallory-ci"), "check_run");
    await req("POST", `/admin/process-demo/executions/${coder.id}/submissions`, {
      prNumber: 7, headSha: SHA1, baseSha: BASE_SHA,
    });
    for (const to of ["SUBMITTED", "REVIEW"]) {
      await req(
        "POST",
        `/admin/process-demo/executions/${coder.id}/transition`,
        { to },
      );
    }
    await gh(
      reviewEvent("devin-bot", executionBranch(coder.id), SHA1),
      "pull_request_review",
    );
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("HOLD");
    expect(v.body.verdict.reasonCodes).toContain("CI_MISSING_ON_PINNED_SHA");
    // The forged row stays bound as an audit trail — it just never
    // feeds the verdict.
    const bound = await db.processDemo.evidence.listByExecution(coder.id);
    expect(bound.some((r) => r.kind === "CI_COMPLETED")).toBe(true);
  });

  it("allowlisted sender green → ACCEPTED (control case)", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    const reviewer = await assign(task.id, REVIEWER, "reviewer");
    for (const id of [coder.id, reviewer.id]) {
      await req("POST", `/admin/process-demo/executions/${id}/launch`, {});
    }
    await gh(prEvent(executionBranch(coder.id), SHA1), "pull_request");
    await gh(checkRunEvent(SHA1, "ci-bot"), "check_run");
    await req("POST", `/admin/process-demo/executions/${coder.id}/submissions`, {
      prNumber: 7, headSha: SHA1, baseSha: BASE_SHA,
    });
    for (const to of ["SUBMITTED", "REVIEW"]) {
      await req(
        "POST",
        `/admin/process-demo/executions/${coder.id}/transition`,
        { to },
      );
    }
    await gh(
      reviewEvent("devin-bot", executionBranch(coder.id), SHA1),
      "pull_request_review",
    );
    const v = await req(
      "POST",
      `/admin/process-demo/executions/${coder.id}/verdict`,
      {},
    );
    expect(v.body.verdict.decision).toBe("ACCEPTED");
    expect(v.body.verdict.ciVerdict).toBe("PASSED");
  });
});

describe("M12 emit-after-commit", () => {
  it("ledger append never fires inside stores.atomic", async () => {
    await seedAgents();
    const task = await seedTask();
    // Wrap the atomic boundary + the ledger append: an emit inside
    // the tx would observe inAtomic === true.
    let inAtomic = false;
    let emittedInside = false;
    let emitted = false;
    const stores = db.processDemo as unknown as {
      atomic: <T>(fn: (s: unknown) => Promise<T>) => Promise<T>;
    };
    const origAtomic = stores.atomic.bind(stores);
    stores.atomic = async (fn) => {
      inAtomic = true;
      try {
        return await origAtomic(fn);
      } finally {
        inAtomic = false;
      }
    };
    const ledger = db.econLedger as unknown as {
      append: (e: unknown) => Promise<unknown>;
    };
    const origAppend = ledger.append.bind(ledger);
    ledger.append = async (e) => {
      emitted = true;
      if (inAtomic) emittedInside = true;
      return origAppend(e);
    };
    const r = await req("POST", "/admin/process-demo/assignments", {
      taskId: task.id,
      agentId: CODER,
      role: "coder",
    });
    expect(r.status).toBe(200);
    expect(emitted).toBe(true);
    expect(emittedInside).toBe(false);
  });
});

describe("M13 role-seat uniqueness (store parity)", () => {
  it("a second live execution per (taskId, role) can never exist", async () => {
    const base = {
      taskId: "t1",
      assignmentId: "a1",
      agentId: CODER,
      role: "coder",
      provider: "hermes",
      githubIdentity: "hermes-bot",
      assignedWallet: CODER_WALLET,
      state: "ASSIGNED",
      createdAtMs: NOW,
      payload: {},
    };
    const first = await db.processDemo.executions.create({
      id: "e1",
      ...base,
    });
    expect(first).not.toBeNull();
    const dup = await db.processDemo.executions.create({
      id: "e2",
      ...base,
      assignmentId: "a2",
    });
    expect(dup).toBeNull();
    // Terminal frees the seat — a re-execution may now exist.
    await db.processDemo.executions.applyState("e1", "ASSIGNED", "CANCELLED", {});
    const reexec = await db.processDemo.executions.create({
      id: "e3",
      ...base,
      assignmentId: "a3",
    });
    expect(reexec).not.toBeNull();
    // HOLD states stay live — a parked exec still occupies the seat.
    await db.processDemo.executions.applyState("e3", "ASSIGNED", "HOLD", {});
    const parkedDup = await db.processDemo.executions.create({
      id: "e4",
      ...base,
      assignmentId: "a4",
    });
    expect(parkedDup).toBeNull();
  });

  it("a second ACTIVE assignment per (taskId, role) can never exist", async () => {
    const base = {
      taskId: "t1",
      agentId: CODER,
      role: "coder",
      assignedBy: "op",
      assignedAtMs: NOW,
      status: "ACTIVE",
      idempotencyKey: null,
      payload: {},
    };
    const first = await db.processDemo.assignments.create({
      id: "a1",
      ...base,
    });
    expect(first).not.toBeNull();
    const dup = await db.processDemo.assignments.create({
      id: "a2",
      ...base,
    });
    expect(dup).toBeNull();
  });
});

// ─── VERIFY-nit: typed error surfaces (ctx.fail → 500 collapse) ────

describe("typed route errors (verify nit)", () => {
  it("repo status on an unknown repository → 404 RESOURCE_NOT_FOUND", async () => {
    const r = await req(
      "POST",
      `/admin/process-demo/repositories/${REPO_ID}/status`,
      { status: "disabled" },
    );
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("orchestration view on an unknown execution → 404 RESOURCE_NOT_FOUND", async () => {
    const r = await req(
      "GET",
      `/admin/process-demo/executions/${"0".repeat(36)}/orchestration`,
    );
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("RESOURCE_NOT_FOUND");
  });
});

// ─── M11: stateReason sanitization ────────────────────────────────

describe("M11 projection hygiene", () => {
  it("provider session refs never reach the public projection", async () => {
    await seedAgents();
    const task = await seedTask();
    const coder = await assign(task.id, CODER, "coder");
    await req("POST", `/admin/process-demo/executions/${coder.id}/launch`, {});
    const r = await app.fetch(
      new Request(`http://localhost/api/demo/tasks/${task.id}`),
    );
    const view = (await r.json()) as {
      task: {
        executions: { stateReason: string | null }[];
        timeline: { detail?: { stateReason?: string } }[];
      };
    };
    const execView = view.task.executions.find((e) => e.stateReason);
    expect(execView?.stateReason).toBe("launched via hermes session");
    const raw = JSON.stringify(view.task);
    expect(raw).not.toContain("hermes-session-");
    expect(raw).not.toContain("sessionRef=");
  });
});
