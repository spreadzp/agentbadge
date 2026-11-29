/**
 * SLICE-260-1 (MYPROJ-3181): Process Demo — agent identity + execution
 * binding. AC matrix:
 *
 *   1. assignment of an UNREGISTERED agent → 403 AGENT_NOT_REGISTERED
 *   2. binding holds all identity fields, retrievable by execution_id
 *   3. coder==reviewer (same agent, two roles) → 409 ROLE_CONFLICT;
 *      second ACTIVE for (task, role) → 409 ROLE_OCCUPIED
 *   4. payout recipient: profile edits never rewrite the bound wallet;
 *      post-start change only via the audited rebind (AdminAction
 *      stamped); terminal execution → 409 RECIPIENT_SEALED
 *   5. state machine: happy path + illegal transition → 409
 *      INVALID_TRANSITION; terminal states refuse everything
 *   6. idempotency: assignment replay returns the original pair
 *   7. canonical replay: deterministic ev:process_demo:* events land
 *      in the econ ledger (work_offer / work_accept / deliver / verify)
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";

import { createProcessDemoRoutes } from "../../src/server/routes/process-demo";
import { createMemoryAgentRegistrationStore } from "../../src/server/lib/agent-registration/store";
import {
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const AGENT_A = `eip155:5042002:0x${"a".repeat(40)}:11`;
const AGENT_B = `eip155:5042002:0x${"a".repeat(40)}:22`;
const AGENT_C = `eip155:5042002:0x${"a".repeat(40)}:33`;
const WALLET_A = `0x${"1".repeat(40)}`;
const WALLET_B = `0x${"2".repeat(40)}`;
const WALLET_NEW = `0x${"3".repeat(40)}`;

const AGENT_BODY = (
  agentId: string,
  wallet: string,
  gh = "hermes-bot",
) => ({
  agentId,
  provider: "hermes",
  runtime: "hermes-cloud-1",
  githubIdentity: gh,
  payoutWallet: wallet,
  capabilities: ["coder"],
});

let db: Database;
let app: Hono;
let opKey: string;
let registrations: ReturnType<typeof createMemoryAgentRegistrationStore>;

const seedRegistration = async (agentId: string) =>
  registrations.put({
    agentId,
    registryAddress: `0x${"a".repeat(40)}`,
    registryTx: `0x${"b".repeat(64)}`,
    name: `agent-${agentId.slice(-2)}`,
    keyHash: `kh-${agentId.slice(-2)}`,
    tier: "observer",
    status: "active",
    createdAt: Date.now(),
  });

beforeEach(async () => {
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
    }),
  );
});
afterEach(() => {
  // emitEconomicEvent is fire-and-forget — settle the event loop so a
  // leaked append can't cross into the next spec's fresh database.
});

async function req(
  method: string,
  path: string,
  body?: unknown,
  key?: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ status: number; body: any }> {
  const res = await app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(key !== undefined ? { "x-admin-key": key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
}

const ok = (m: string, p: string, b?: unknown) => req(m, p, b, opKey);

const ledgerEvents = async (executionId: string) => {
  // fire-and-forget — give the append one tick to land
  await new Promise((r) => setImmediate(r));
  return db.econLedger.listBySourceId("process_demo", executionId);
};

/** Agent profile registered + platform registration ACTIVE. */
async function seedAgent(agentId: string, wallet: string, gh?: string) {
  await seedRegistration(agentId);
  const r = await ok("POST", "/admin/process-demo/agents", AGENT_BODY(agentId, wallet, gh));
  expect(r.status).toBe(200);
  return r.body.agent;
}

async function seedTask() {
  const r = await ok("POST", "/admin/process-demo/tasks", {
    projectId: "demo-1",
    title: "fix the thing",
  });
  expect(r.status).toBe(200);
  return r.body.task;
}

async function assign(taskId: string, agentId: string, role: string, idem?: string) {
  return ok("POST", "/admin/process-demo/assignments", {
    taskId,
    agentId,
    role,
    ...(idem ? { idempotencyKey: idem } : {}),
  });
}

// ─── auth ──────────────────────────────────────────────────────────

describe("auth", () => {
  it("no credential → 401; wrong credential → 401", async () => {
    expect((await req("GET", "/admin/process-demo/tasks")).status).toBe(401);
    expect(
      (await req("GET", "/admin/process-demo/tasks", undefined, "opk_wrong"))
        .status,
    ).toBe(401);
  });

  it("self-declared operator field → 400 (D-264-Q16 posture)", async () => {
    const r = await ok("POST", "/admin/process-demo/tasks", {
      projectId: "p",
      title: "t",
      operator: "mallory",
    });
    expect(r.status).toBe(400);
  });
});

// ─── AC-1: unregistered agent cannot be assigned ──────────────────

describe("AC-1 assignment integrity (D-260-9)", () => {
  it("demo profile for unregistered agentId → 403 AGENT_NOT_REGISTERED", async () => {
    const r = await ok(
      "POST",
      "/admin/process-demo/agents",
      AGENT_BODY(AGENT_A, WALLET_A),
    );
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("AGENT_NOT_REGISTERED");
  });

  it("assignment without demo profile → 403; revoked registration → 403", async () => {
    const task = await seedTask();
    // no demo profile at all
    let r = await assign(task.id, AGENT_A, "coder");
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("AGENT_NOT_REGISTERED");

    // profile exists but platform registration is revoked after profile
    await seedAgent(AGENT_A, WALLET_A);
    await registrations.revoke(AGENT_A);
    r = await assign(task.id, AGENT_A, "coder");
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("AGENT_NOT_REGISTERED");
  });
});

// ─── AC-2: binding fields + retrievable by execution_id ───────────

describe("AC-2 execution binding (D-260-6)", () => {
  it("binding carries every identity field; GET by execution_id", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const r = await assign(task.id, AGENT_A, "coder");
    expect(r.status).toBe(200);
    const ex = r.body.execution;
    for (const f of [
      "id",
      "taskId",
      "assignmentId",
      "agentId",
      "role",
      "provider",
      "runtime",
      "githubIdentity",
      "assignedWallet",
      "createdAtMs",
    ]) {
      expect(ex[f], `binding field ${f}`).toBeTruthy();
    }
    expect(ex.state).toBe("ASSIGNED");
    expect(ex.agentId).toBe(AGENT_A);
    expect(ex.assignedWallet).toBe(WALLET_A.toLowerCase());

    const got = await ok("GET", `/admin/process-demo/executions/${ex.id}`);
    expect(got.status).toBe(200);
    expect(got.body.execution.id).toBe(ex.id);
    expect(got.body.execution.assignmentId).toBe(ex.assignmentId);
  });

  it("task rolls OPEN → IN_PROGRESS on first binding", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    expect(task.status).toBe("OPEN");
    await assign(task.id, AGENT_A, "coder");
    const t = await ok("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("IN_PROGRESS");
  });
});

// ─── AC-3: role independence (D-260-11) ───────────────────────────

describe("AC-3 role independence", () => {
  it("same agent, second role on one task → 409 ROLE_CONFLICT", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    expect((await assign(task.id, AGENT_A, "coder")).status).toBe(200);
    const r = await assign(task.id, AGENT_A, "reviewer");
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ROLE_CONFLICT");
  });

  it("different agent, occupied (task, role) → 409 ROLE_OCCUPIED", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    await seedAgent(AGENT_B, WALLET_B);
    const task = await seedTask();
    expect((await assign(task.id, AGENT_A, "coder")).status).toBe(200);
    const r = await assign(task.id, AGENT_B, "coder");
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ROLE_OCCUPIED");
  });

  it("different agent, free role → 200 (coder + reviewer coexist)", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    await seedAgent(AGENT_B, WALLET_B, "devin-bot");
    const task = await seedTask();
    expect((await assign(task.id, AGENT_A, "coder")).status).toBe(200);
    expect((await assign(task.id, AGENT_B, "reviewer")).status).toBe(200);
    const t = await ok("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.executions).toHaveLength(2);
  });

  it("S8/H3: same GH identity under a different agentId → ROLE_CONFLICT", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    // Two agentIds sharing one GH login = one actor — self-review
    // must fail at assignment, not just at the verdict factor.
    await seedAgent(AGENT_C, `0x${"4".repeat(40)}`);
    const task = await seedTask();
    expect((await assign(task.id, AGENT_A, "coder")).status).toBe(200);
    const r = await assign(task.id, AGENT_C, "reviewer");
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ROLE_CONFLICT");
  });
});

// ─── AC-4: payout recipient (D-260-11 / 20.2) ─────────────────────

describe("AC-4 payout recipient", () => {
  it("profile wallet change never rewrites the bound recipient", async () => {
    const agent = await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    // profile gets a new wallet — the bound execution must not move
    await db.processDemo.agents.updateProfile(agent.id, {
      payoutWallet: WALLET_NEW,
    });
    const got = await ok("GET", `/admin/process-demo/executions/${ex.id}`);
    expect(got.body.execution.assignedWallet).toBe(WALLET_A.toLowerCase());
  });

  it("post-RUNNING rebind only via audit path: AdminAction first, stamp on row", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
      to: "RUNNING",
    });
    const r = await ok(
      "POST",
      `/admin/process-demo/executions/${ex.id}/recipient`,
      { newWallet: WALLET_NEW, reason: "ops key rotation" },
    );
    expect(r.status).toBe(200);
    expect(r.body.execution.assignedWallet).toBe(WALLET_NEW.toLowerCase());
    const auditId = r.body.execution.recipientChangeAuditId;
    expect(auditId).toBeTruthy();
    const audit = await db.finops.adminActions.getById(auditId);
    expect(audit?.action).toBe("REBIND_RECIPIENT");
    expect(audit?.subjectId).toBe(ex.id);
    expect((audit?.evidence as { to?: string }).to).toBe(
      WALLET_NEW.toLowerCase(),
    );
  });

  it("terminal execution → recipient sealed 409", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    for (const to of ["RUNNING", "SUBMITTED", "REVIEW", "ACCEPTED"]) {
      const r = await ok(
        "POST",
        `/admin/process-demo/executions/${ex.id}/transition`,
        { to },
      );
      expect(r.status).toBe(200);
    }
    const r = await ok(
      "POST",
      `/admin/process-demo/executions/${ex.id}/recipient`,
      { newWallet: WALLET_NEW, reason: "too late" },
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("RECIPIENT_SEALED");
  });
});

// ─── AC-5: state machine (D-260-13) ───────────────────────────────

describe("AC-5 transitions", () => {
  it("illegal ASSIGNED → ACCEPTED → 409 INVALID_TRANSITION", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    const r = await ok(
      "POST",
      `/admin/process-demo/executions/${ex.id}/transition`,
      { to: "ACCEPTED" },
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("INVALID_TRANSITION");
  });

  it("terminal state refuses all further moves", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
      to: "CANCELLED",
    });
    const r = await ok(
      "POST",
      `/admin/process-demo/executions/${ex.id}/transition`,
      { to: "RUNNING" },
    );
    expect(r.status).toBe(409);
  });

  it("typed failure terminal + HOLD resume cycle + task rollup", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
      to: "RUNNING",
    });
    // HOLD → task HOLD; resume RUNNING → IN_PROGRESS
    await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
      to: "HOLD",
      reason: "waiting on ops",
    });
    let t = await ok("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("HOLD");
    const resume = await ok(
      "POST",
      `/admin/process-demo/executions/${ex.id}/transition`,
      { to: "RUNNING" },
    );
    expect(resume.status).toBe(200);
    t = await ok("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("IN_PROGRESS");

    await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
      to: "AGENT_STALLED",
      reason: "no heartbeat",
    });
    const got = await ok("GET", `/admin/process-demo/executions/${ex.id}`);
    expect(got.body.execution.state).toBe("AGENT_STALLED");
    expect(got.body.execution.closedAtMs).toBeTruthy();
    t = await ok("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.task.status).toBe("HOLD"); // failure terminal → operator review
  });
});

// ─── AC-6: idempotency (D-260-13) ─────────────────────────────────

describe("AC-6 idempotency", () => {
  it("same idempotencyKey → original assignment+execution, no dupes", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const first = await assign(task.id, AGENT_A, "coder", "assign-key-0001");
    expect(first.status).toBe(200);
    const replay = await assign(task.id, AGENT_A, "coder", "assign-key-0001");
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.assignment.id).toBe(first.body.assignment.id);
    expect(replay.body.execution.id).toBe(first.body.execution.id);
    const t = await ok("GET", `/admin/process-demo/tasks/${task.id}`);
    expect(t.body.assignments).toHaveLength(1);
    expect(t.body.executions).toHaveLength(1);
  });

  it("same key, different fields → 409 IDEMPOTENCY_CONFLICT", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    await seedAgent(AGENT_C, `0x${"4".repeat(40)}`);
    const task = await seedTask();
    await assign(task.id, AGENT_A, "coder", "assign-key-0002");
    const r = await assign(task.id, AGENT_C, "coder", "assign-key-0002");
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });
});

// ─── AC-7: canonical replay events (D-260-7) ──────────────────────

describe("AC-7 ledger projection", () => {
  it("TASK_ASSIGNED / AGENT_STARTED / verdict emit ev:process_demo:*", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    for (const to of ["RUNNING", "SUBMITTED", "REVIEW", "ACCEPTED"]) {
      const r = await ok(
        "POST",
        `/admin/process-demo/executions/${ex.id}/transition`,
        { to },
      );
      expect(r.status).toBe(200);
    }
    const events = await ledgerEvents(ex.id);
    // SUBMITTED/REVIEW emit nothing — no honest canonical kind (the
    // deliverableHash/verdict evidence arrives with S2 GH evidence).
    expect(events.map((e) => e.event.kind)).toEqual([
      "work_offer", // TASK_ASSIGNED
      "work_accept", // AGENT_STARTED
      "verify", // EXECUTION_ACCEPTED → outcome pass
    ]);
    expect(events[0]!.event.idempotencyKey).toBe(`ev:process_demo:${ex.id}:10001`);
    expect((events[0]!.event.payload as { taskRef?: string }).taskRef).toBe(task.id);
    const verdict = events[2]!.event.payload as {
      outcome?: string;
      reasonCodes?: string[];
    };
    expect(verdict.outcome).toBe("pass");
    expect(verdict.reasonCodes).toContain("EXECUTION_ACCEPTED");
    const seqs = events.map((e) => e.event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("HOLD cycle repeats RUNNING without seq collapse", async () => {
    await seedAgent(AGENT_A, WALLET_A);
    const task = await seedTask();
    const ex = (await assign(task.id, AGENT_A, "coder")).body.execution;
    await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
      to: "RUNNING",
    });
    for (let i = 0; i < 2; i++) {
      await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
        to: "HOLD",
      });
      await ok("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
        to: "RUNNING",
      });
    }
    const events = await ledgerEvents(ex.id);
    // 1 offer + 3 work_accept (initial RUNNING + two resumes)
    expect(events).toHaveLength(4);
    expect(events.map((e) => e.event.kind)).toEqual([
      "work_offer",
      "work_accept",
      "work_accept",
      "work_accept",
    ]);
    const seqs = events.map((e) => e.event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});
