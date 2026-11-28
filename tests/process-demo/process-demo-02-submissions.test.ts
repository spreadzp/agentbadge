/**
 * SLICE-260-2 (MYPROJ-3182): submission snapshots (D-260-8) —
 * collector-verified pin, immutability, retro-bind, deliver emit.
 *
 *   1. pin verifies against collected PR evidence (head must match
 *      the last observed head) — unverified claim → 409
 *   2. snapshot immutable: same SHA → idempotent replay; store-level
 *      (executionId,iteration)/(executionId,headSha) dedupe → null
 *   3. retro-bind: unbound PR evidence fills execution link +
 *      actorMatch recompute at pin
 *   4. RUNNING→SUBMITTED transition + `deliver` event (hex32
 *      deliverableHash, attempt=iteration)
 *   5. wrong state / repo not allowlisted → 409
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDatabase, type Database } from "@agentbadge/database";

import { createProcessDemoRoutes } from "../../src/server/routes/process-demo";
import { createMemoryAgentRegistrationStore } from "../../src/server/lib/agent-registration/store";
import { deliverableHashOf } from "../../src/server/lib/process-demo/submissions";
import { snapshotSeq } from "../../src/server/lib/process-demo/evidence-contracts";
import {
  createMemoryOperatorStore,
  seedOperator,
} from "../helpers/operators";

const SECRET = "whsec_test_2602b";
const AGENT_A = `eip155:5042002:0x${"a".repeat(40)}:11`;
const WALLET_A = `0x${"1".repeat(40)}`;
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const BASE_SHA = "f".repeat(40);
const REPO_ID = 99887766;
const REPO = {
  id: REPO_ID,
  name: "demo-repo",
  full_name: "acme/demo-repo",
  owner: { login: "acme" },
};

let db: Database;
let app: Hono;
let opKey: string;
let registrations: ReturnType<typeof createMemoryAgentRegistrationStore>;

const sign = (body: string) =>
  `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;

const prEvent = (branch: string, sha: string, action = "opened") =>
  JSON.stringify({
    action,
    number: 7,
    pull_request: {
      number: 7,
      head: { ref: branch, sha },
      base: { ref: "main", sha: BASE_SHA },
      user: { login: "hermes-bot" },
      html_url: "https://github.com/acme/demo-repo/pull/7",
      updated_at: "2026-11-28T10:01:00Z",
    },
    repository: REPO,
    sender: { login: "hermes-bot" },
  });

async function hook(body: string, event: string, del: string) {
  return app.fetch(
    new Request("http://localhost/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": del,
        "x-github-event": event,
        "x-hub-signature-256": sign(body),
      },
      body,
    }),
  );
}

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

const ledgerEvents = async (executionId: string) => {
  await new Promise((r) => setImmediate(r));
  return db.econLedger.listBySourceId("process_demo", executionId);
};

async function seedRunningExec() {
  await registrations.put({
    agentId: AGENT_A,
    registryAddress: `0x${"a".repeat(40)}`,
    registryTx: `0x${"b".repeat(64)}`,
    name: "agent-a",
    keyHash: "kh-a",
    tier: "observer",
    status: "active",
    createdAt: Date.now(),
  });
  await req("POST", "/admin/process-demo/agents", {
    agentId: AGENT_A,
    provider: "hermes",
    githubIdentity: "hermes-bot",
    payoutWallet: WALLET_A,
  });
  const t = await req("POST", "/admin/process-demo/tasks", {
    projectId: "demo-1",
    title: "t",
  });
  const a = await req("POST", "/admin/process-demo/assignments", {
    taskId: t.body.task.id,
    agentId: AGENT_A,
    role: "coder",
  });
  const ex = a.body.execution;
  await req("POST", `/admin/process-demo/executions/${ex.id}/transition`, {
    to: "RUNNING",
  });
  await req("POST", "/admin/process-demo/repositories", {
    repositoryId: REPO_ID,
    owner: "acme",
    name: "demo-repo",
  });
  return { task: t.body.task, exec: a.body.execution };
}

const submit = (execId: string, sha: string, repoId?: number) =>
  req("POST", `/admin/process-demo/executions/${execId}/submissions`, {
    ...(repoId ? { repositoryId: repoId } : {}),
    prNumber: 7,
    headSha: sha,
    baseSha: BASE_SHA,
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
      webhookSecret: SECRET,
    }),
  );
});

// ─── AC-1: verified pin ───────────────────────────────────────────

describe("AC-1 collector-verified pin", () => {
  it("pin succeeds → snapshot fields, RUNNING→SUBMITTED, deliver emit", async () => {
    const { exec } = await seedRunningExec();
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    const r = await submit(exec.id, SHA1);
    expect(r.status).toBe(200);
    const s = r.body.snapshot;
    expect(s.iteration).toBe(1);
    expect(s.taskId).toBe(exec.taskId);
    expect(s.executionId).toBe(exec.id);
    expect(s.prNumber).toBe(7);
    expect(s.headSha).toBe(SHA1);
    expect(s.baseSha).toBe(BASE_SHA);
    expect(s.repositoryId).toBe(REPO_ID);
    expect(s.submittedAtMs).toBeGreaterThan(0);
    expect(r.body.execution.state).toBe("SUBMITTED");
    expect(r.body.execution.submittedAtMs).toBeGreaterThan(0);

    const events = await ledgerEvents(exec.id);
    const deliver = events.find((e) => e.event.kind === "deliver");
    expect(deliver).toBeTruthy();
    const p = deliver!.event.payload as {
      deliverableHash?: string;
      attempt?: number;
      taskRef?: string;
    };
    expect(p.deliverableHash).toBe(deliverableHashOf(REPO_ID, SHA1));
    expect(p.attempt).toBe(1);
    expect(p.taskRef).toBe(exec.taskId);
    expect(deliver!.event.idempotencyKey).toBe(
      `ev:process_demo:${exec.id}:${snapshotSeq(1)}`,
    );
  });

  it("unverified head (collector saw different/nothing) → 409 SUBMISSION_UNVERIFIED", async () => {
    const { exec } = await seedRunningExec();
    // collector has seen nothing
    let r = await submit(exec.id, SHA1);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SUBMISSION_UNVERIFIED");
    // collector saw SHA1, submit claims SHA2
    await hook(prEvent("feature-x", SHA1), "pull_request", "d2");
    r = await submit(exec.id, SHA2);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SUBMISSION_UNVERIFIED");
    // a synchronize bumps the observed head to SHA2 → now it pins
    await hook(prEvent("feature-x", SHA2, "synchronize"), "pull_request", "d3");
    r = await submit(exec.id, SHA2);
    expect(r.status).toBe(200);
    expect(r.body.snapshot.headSha).toBe(SHA2);
  });

  it("non-allowlisted repo → 409 REPO_NOT_ALLOWED", async () => {
    const { exec } = await seedRunningExec();
    const r = await submit(exec.id, SHA1, 12345);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("REPO_NOT_ALLOWED");
  });
});

// ─── AC-2: immutability + idempotency ─────────────────────────────

describe("AC-2 snapshot immutability", () => {
  it("same-SHA resubmit → replayed, same snapshot, no new revision", async () => {
    const { exec } = await seedRunningExec();
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    const first = await submit(exec.id, SHA1);
    const again = await submit(exec.id, SHA1);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.snapshot.id).toBe(first.body.snapshot.id);
    const list = await req(
      "GET",
      `/admin/process-demo/executions/${exec.id}/submissions`,
    );
    expect(list.body.snapshots).toHaveLength(1);
    const events = await ledgerEvents(exec.id);
    expect(events.filter((e) => e.event.kind === "deliver")).toHaveLength(1);
  });

  it("store dedupe: same (exec,iteration) or (exec,sha) → null (no overwrite path)", async () => {
    const { exec } = await seedRunningExec();
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    await submit(exec.id, SHA1);
    const dupe = await db.processDemo.snapshots.create({
      id: "snap-x",
      taskId: exec.taskId,
      executionId: exec.id,
      iteration: 1,
      repositoryId: REPO_ID,
      prNumber: 7,
      headSha: SHA2,
      baseSha: BASE_SHA,
      submittedAtMs: Date.now(),
      recordedBy: "test",
      payload: {},
    });
    expect(dupe).toBeNull(); // iteration 1 taken
    const dupe2 = await db.processDemo.snapshots.create({
      id: "snap-y",
      taskId: exec.taskId,
      executionId: exec.id,
      iteration: 2,
      repositoryId: REPO_ID,
      prNumber: 7,
      headSha: SHA1,
      baseSha: BASE_SHA,
      submittedAtMs: Date.now(),
      recordedBy: "test",
      payload: {},
    });
    expect(dupe2).toBeNull(); // headSha taken — same sha never a 2nd revision
  });

  it("new SHA after synchronize → revision 2, snapshots coexist", async () => {
    const { exec } = await seedRunningExec();
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    await submit(exec.id, SHA1);
    await hook(prEvent("feature-x", SHA2, "synchronize"), "pull_request", "d2");
    // SUBMITTED state still accepts a pin (pre-review resubmission)
    const r2 = await submit(exec.id, SHA2);
    expect(r2.status).toBe(200);
    expect(r2.body.snapshot.iteration).toBe(2);
    const list = await req(
      "GET",
      `/admin/process-demo/tasks/${exec.taskId}/submissions`,
    );
    expect(list.body.snapshots).toHaveLength(2);
    expect(list.body.snapshots.map((s: { iteration: number }) => s.iteration)).toEqual([1, 2]);
  });
});

// ─── AC-3: retro-bind ─────────────────────────────────────────────

describe("AC-3 evidence retro-binding", () => {
  it("unbound PR evidence binds at pin + actorMatch recomputes", async () => {
    const { exec } = await seedRunningExec();
    // PR without pd/ marker → unbound at collect time
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    let ev = await req(
      "GET",
      `/admin/process-demo/tasks/${exec.taskId}/evidence`,
    );
    expect(ev.body.evidence).toHaveLength(0);
    const r = await submit(exec.id, SHA1);
    expect(r.status).toBe(200);
    expect(r.body.bound).toBe(1);
    const row = (await db.processDemo.evidence.getByDedupeKey(
      `gh:${REPO_ID}:pr:7:opened:${SHA1}`,
    ))!;
    expect(row.executionId).toBe(exec.id);
    expect(row.taskId).toBe(exec.taskId);
    expect(row.agentId).toBe(AGENT_A);
    expect(row.actorMatch).toBe(true);
    expect(row.snapshotId).toBe(r.body.snapshot.id);
    ev = await req(
      "GET",
      `/admin/process-demo/tasks/${exec.taskId}/evidence`,
    );
    expect(ev.body.evidence).toHaveLength(1);
  });

  it("a second execution cannot pin a PR bound to another (S8/M8)", async () => {
    const { exec } = await seedRunningExec();
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    await submit(exec.id, SHA1);
    // A second task's execution pinning the same PR would inherit its
    // bound evidence (reviewer factor, CI lineage) — the pin is a
    // cross-exec claim, rejected before any snapshot exists.
    const t2 = await req("POST", "/admin/process-demo/tasks", {
      projectId: "demo-1",
      title: "t2",
    });
    const a2 = await req("POST", "/admin/process-demo/assignments", {
      taskId: t2.body.task.id,
      agentId: AGENT_A,
      role: "coder",
    });
    const exec2 = a2.body.execution;
    await req("POST", `/admin/process-demo/executions/${exec2.id}/transition`, {
      to: "RUNNING",
    });
    const r2 = await submit(exec2.id, SHA1);
    expect(r2.status).toBe(409);
    expect(r2.body.code).toBe("SUBMISSION_FOREIGN_PR");
    const row = (await db.processDemo.evidence.getByDedupeKey(
      `gh:${REPO_ID}:pr:7:opened:${SHA1}`,
    ))!;
    expect(row.executionId).toBe(exec.id); // still the first binding
    expect(row.taskId).toBe(exec.taskId);
  });
});

// ─── AC-4: state gating ───────────────────────────────────────────

describe("AC-4 state gating", () => {
  it("REVIEW-state execution → 409 SUBMISSION_STATE", async () => {
    const { exec } = await seedRunningExec();
    await hook(prEvent("feature-x", SHA1), "pull_request", "d1");
    await submit(exec.id, SHA1);
    await req("POST", `/admin/process-demo/executions/${exec.id}/transition`, {
      to: "REVIEW",
    });
    await hook(prEvent("feature-x", SHA2, "synchronize"), "pull_request", "d2");
    const r = await submit(exec.id, SHA2);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SUBMISSION_STATE");
  });

  it("ASSIGNED (pre-RUNNING) execution → 409", async () => {
    const { exec } = await seedRunningExec();
    // fresh exec in ASSIGNED: create a second role-free task+assignee
    const t = await req("POST", "/admin/process-demo/tasks", {
      projectId: "demo-1",
      title: "t2",
    });
    const a = await req("POST", "/admin/process-demo/assignments", {
      taskId: t.body.task.id,
      agentId: AGENT_A,
      role: "coder",
    });
    const fresh = a.body.execution;
    await hook(prEvent("feature-x", SHA1), "pull_request", "d5");
    const r = await submit(fresh.id, SHA1);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SUBMISSION_STATE");
    void exec;
  });
});
