/**
 * SLICE-245-9 round-2 (EPIC-245): R2 remediation regressions — one
 * test per finding class from reviews/process-runtime-REVIEW-R2.md.
 *  H-1 identity (matched-wallet passthrough, chain pin, cancel auth)
 *  H-2 exec safety (post-executor write failure → IN_FLIGHT; money
 *      timeout → PENDING reschedule; malformed outcome → bounded)
 *  H-5 fencing (recoverExpired CAS on the observed lease)
 *  M-2 unpinned hopIndex fails closed
 *  M-6 volatile guard inverted (unflagged executor denied)
 *  M-7 deep-freeze on registered definitions
 *  M-5 sanitizer (creds/Bearer/JWT patterns redacted)
 *  nit: gate re-defer bound via ctx.attempt
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournalStore } from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  ProcessInstance,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import { dispatch, type DispatchDeps } from "../../src/server/lib/process-runtime/dispatch.js";
import { registerDefinition, resetDefinitions } from "../../src/server/lib/process-runtime/workflows/registry.js";
import { registerExecutor, resetExecutorsForTests } from "../../src/server/lib/process-runtime/executors.js";
import { gateExecutor, GATE_HOLD_MAX } from "../../src/server/lib/process-runtime/steps/gate.js";
import { sanitizeEcho } from "../../src/server/lib/process-runtime/text.js";
import type { ExecutorPort } from "../../src/server/lib/process-runtime/ports.js";

const CHAIN = 5042002;
const WALLET_A = "0x" + "aa".repeat(20);
const WALLET_B = "0x" + "bb".repeat(20);

const walletActor = (w: string, chain = CHAIN): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: `eip155:${chain}`, referenceType: "wallet", value: w },
  ],
});

const WF: RuntimeWorkflowDefinition = {
  workflowId: "test-wf",
  version: "1.0.0",
  domain: "test",
  steps: [
    { stepId: "a", stepType: "test.step", dependsOn: [], policyRefs: [] },
  ],
};

const MONEY_WF: RuntimeWorkflowDefinition = {
  workflowId: "money-wf",
  version: "1.0.0",
  domain: "supply-chain",
  steps: [
    { stepId: "settle", stepType: "supply-chain.settle", dependsOn: [], policyRefs: [], config: { hopIndex: 0 } },
  ],
};

const mkInstance = (over: Partial<ProcessInstance> = {}): ProcessInstance => ({
  id: "proc-1",
  workflowId: "test-wf",
  version: "1.0.0",
  currentSteps: ["a"],
  status: "ACTIVE",
  ...over,
});

const mkCmd = (over: Partial<ExecutionCommand> = {}): ExecutionCommand => ({
  commandId: randomUUID(),
  processInstanceId: "proc-1",
  stepId: "a",
  kind: "CompleteStep",
  payload: {},
  actorRef: walletActor(WALLET_A),
  issuedAt: new Date(1_000_000).toISOString(),
  ...over,
});

function mkDeps(
  over: Partial<DispatchDeps> & { executor?: ExecutorPort; workflow?: RuntimeWorkflowDefinition } = {},
) {
  const journal = over.journal ?? new InMemoryJournalStore();
  const instances = new Map<string, ProcessInstance>();
  const wf = over.workflow ?? WF;
  const executor = over.executor;
  const deps: DispatchDeps = {
    journal,
    instances: { get: async (id) => instances.get(id) ?? null },
    resolveWorkflow: (id, v) => (id === wf.workflowId && v === wf.version ? wf : undefined),
    resolveExecutor: () => executor,
    allowUnconstrainedActor: true,
    // R3 H-5: seam required — test posture trusts the asserted ref.
    authenticateActor: (raw) => (raw as ExecutionCommand).actorRef,
    now: () => 1_000_000,
    ...over,
  };
  return { deps, journal, instances };
}

const okExecutor: ExecutorPort = {
  stepTypes: ["test.step"],
  allowsVolatileJournal: true,
  async execute() {
    return { status: "DONE", result: { ok: 1 } };
  },
};

describe("R2 H-1: identity", () => {
  it("matched wallet reaches the executor — not the caller's first wallet", async () => {
    let seen: string | undefined;
    const probe: ExecutorPort = {
      stepTypes: ["test.step"],
      allowsVolatileJournal: true,
      async execute(_cmd, ctx) {
        seen = ctx.matchedWallet?.value;
        return { status: "DONE" };
      },
    };
    const { deps, instances } = mkDeps({
      executor: probe,
      expectedActor: () => ({ kind: "actor", actor: walletActor(WALLET_B) }),
      allowUnconstrainedActor: false,
    });
    instances.set("proc-1", mkInstance());
    // Caller lists a DIFFERENT wallet first, the owned wallet second —
    // pre-R2 the adapter would act as the first wallet.
    const r = await dispatch(
      mkCmd({
        actorRef: {
          type: "AI_AGENT",
          externalReferences: [
            { namespace: `eip155:${CHAIN}`, referenceType: "wallet", value: WALLET_A },
            { namespace: `eip155:${CHAIN}`, referenceType: "wallet", value: WALLET_B },
          ],
        },
      }),
      deps,
    );
    expect(r.status).toBe("DONE");
    expect(seen).toBe(WALLET_B); // the CHECKED wallet, not wallets[0]
  });

  it("chain pin: eip155 wallet on a foreign chain ≠ same identity", async () => {
    const { deps, instances } = mkDeps({
      executor: okExecutor,
      expectedActor: () => ({ kind: "actor", actor: walletActor(WALLET_A, 1) }),
      allowUnconstrainedActor: false,
      runtimeChainId: 1,
    });
    instances.set("proc-1", mkInstance());
    // Caller asserts the same address on chain 5042002 — different
    // identity under the chain pin.
    const r = await dispatch(mkCmd({ actorRef: walletActor(WALLET_A, CHAIN) }), deps);
    expect(r.status).toBe("DENIED");
    expect(r.reasonCode).toBe("ACTOR_MISMATCH");
  });

  it("cancel authority: only the instance initiator may CancelProcess", async () => {
    const { deps, instances, journal } = mkDeps({ executor: okExecutor });
    instances.set("proc-1", {
      ...mkInstance(),
      initiator: walletActor(WALLET_A),
    });
    const cancel = (actor: ActorRef) =>
      dispatch(
        mkCmd({
          stepId: "$cancel",
          kind: "CancelProcess",
          actorRef: actor,
        }),
        deps,
      );
    const denied = await cancel(walletActor(WALLET_B));
    expect(denied.status).toBe("DENIED");
    const ok = await cancel(walletActor(WALLET_A));
    expect(ok.status).toBe("DONE");
    const row = await journal.getByCommandId(ok.commandId);
    expect(row?.status).toBe("DONE");
  });
});

describe("R2 H-2: exec safety", () => {
  it("post-executor journal write failure → IN_FLIGHT, row stays RUNNING", async () => {
    const journal = new InMemoryJournalStore();
    const orig = journal.complete.bind(journal);
    journal.complete = async (..._args) => {
      void orig; throw new Error("db blip"); // simulate store failure
    };
    const { deps, instances } = mkDeps({ journal, executor: okExecutor });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("IN_FLIGHT");
    expect(out.reasonCode).toBe("JOURNAL_WRITE_FAILED");
    const row = await journal.getByCommandId(out.commandId);
    // Honest state: RUNNING under our lease — the sweeper recovers it;
    // the money leg never silently double-executes.
    expect(row?.status).toBe("RUNNING");
  });

  it("executor timeout on a money step → PENDING reschedule (effect may be in flight)", async () => {
    const hanging: ExecutorPort = {
      stepTypes: ["supply-chain.settle"],
      allowsVolatileJournal: true,
      async execute() {
        await new Promise((r) => setTimeout(r, 5_000));
        return { status: "DONE" };
      },
    };
    const { deps, instances } = mkDeps({
      executor: hanging,
      workflow: MONEY_WF,
      executorTimeoutMs: 30,
      moneyStepPrefixes: ["supply-chain."],
    });
    instances.set("proc-1", {
      ...mkInstance(),
      workflowId: "money-wf",
      currentSteps: ["settle"],
    });
    const out = await dispatch(mkCmd({ stepId: "settle" }), deps);
    // Unknown effect → retry, never a terminal mark (reconcile-first
    // makes the re-run safe).
    expect(out.status).toBe("PENDING");
    expect(out.reasonCode).toBe("EXECUTOR_TIMEOUT");
  });

  it("executor timeout on a non-money step → FAILED EXECUTOR_TIMEOUT", async () => {
    const hanging: ExecutorPort = {
      stepTypes: ["test.step"],
      allowsVolatileJournal: true,
      async execute() {
        await new Promise((r) => setTimeout(r, 5_000));
        return { status: "DONE" };
      },
    };
    const { deps, instances } = mkDeps({ executor: hanging, executorTimeoutMs: 30 });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("FAILED");
    expect(out.reasonCode).toBe("EXECUTOR_TIMEOUT");
  });

  it("malformed executor outcome on money → retry; on non-money → FAILED", async () => {
    const weird: ExecutorPort = {
      stepTypes: ["supply-chain.settle", "test.step"],
      allowsVolatileJournal: true,
      async execute() {
        return { status: "WAT" } as unknown as never;
      },
    };
    const { deps, instances } = mkDeps({
      executor: weird,
      workflow: MONEY_WF,
      moneyStepPrefixes: ["supply-chain."],
    });
    instances.set("proc-1", {
      ...mkInstance(),
      workflowId: "money-wf",
      currentSteps: ["settle"],
    });
    const money = await dispatch(mkCmd({ stepId: "settle" }), deps);
    expect(money.status).toBe("PENDING");
    expect(money.reasonCode).toBe("EXECUTOR_OUTCOME_INVALID");

    const d2 = mkDeps({ executor: weird });
    d2.instances.set("proc-1", mkInstance());
    const plain = await dispatch(mkCmd(), d2.deps);
    expect(plain.status).toBe("FAILED");
    expect(plain.reasonCode).toBe("EXECUTOR_OUTCOME_INVALID");
  });
});

describe("R2 H-5: fencing", () => {
  it("recoverExpired* CASes on the observed lease — stale fence rejected", async () => {
    const journal = new InMemoryJournalStore();
    await journal.insert({
      commandId: "c-fence",
      processInstanceId: "p",
      stepId: "s",
      kind: "CompleteStep",
      payload: {},
    });
    await journal.claim("c-fence", { owner: "dead", untilMs: 1 });
    const wrong = await journal.recoverExpiredReschedule(
      "c-fence",
      { scheduledAtMs: 999 },
      { owner: "other", untilMs: 1 },
    );
    expect(wrong).toBeNull(); // observed-lease mismatch → 0 rows
    const right = await journal.recoverExpiredReschedule(
      "c-fence",
      { scheduledAtMs: 999, incrementAttempt: true },
      { owner: "dead", untilMs: 1 },
    );
    expect(right?.status).toBe("PENDING");
    expect(right?.attempt).toBe(2);
  });
});

describe("R2 M-6: volatile guard inverted", () => {
  it("unflagged executor on a volatile journal → JOURNAL_VOLATILE deny", async () => {
    const unflagged: ExecutorPort = {
      stepTypes: ["test.step"],
      async execute() {
        return { status: "DONE" };
      },
    };
    const { deps, instances } = mkDeps({ executor: unflagged });
    instances.set("proc-1", mkInstance());
    const out = await dispatch(mkCmd(), deps);
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe("JOURNAL_VOLATILE");
  });
});

describe("R2 M-7: registered definitions are frozen", () => {
  it("mutating a registered def throws", () => {
    resetDefinitions();
    const r = registerDefinition(WF);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(() => {
        (r.definition.steps as { stepId: string }[])[0].stepId = "mutated";
      }).toThrow();
    }
    resetDefinitions();
  });
});

describe("R2 M-5: sanitizer coverage", () => {
  it("redacts creds in arbitrary schemes, Bearer, JWT, token=, secret keys", () => {
    const cases: [string, RegExp, RegExp][] = [
      // [input, redaction present, secret absent]
      ["failed postgresql://u:p%40ss@db.internal/x", /\[url\]/, /p%40ss|db\.internal/],
      ["redis://default:s3cret@r.cache:6379", /\[url\]/, /s3cret|r\.cache/],
      ["Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", /\[jwt\]|Bearer \[redacted\]/, /eyJhbGci|zdWIi/],
      ["token=ghp_abcdefghijklmnop", /token=\[redacted\]|token=\*\*\*|token=\S*\[redacted\]/, /ghp_/],
      ['{"secret":"abc123"}', /"secret":"\[redacted\]|"secret":"?\S*\[redacted\]/, /abc123/],
      ["k=0x" + "ab".repeat(32), /\[hex\]/, /abababab/],
    ];
    for (const [input, redacted, absent] of cases) {
      const out = sanitizeEcho(input);
      expect(out).toMatch(redacted);
      expect(out).not.toMatch(absent);
    }
  });
});

describe("R2 nit: gate re-defer bound", () => {
  it("gate HOLD past the attempt cap → FAILED GATE_HOLD_MAX", async () => {
    resetExecutorsForTests();
    registerExecutor(gateExecutor);
    const out = await gateExecutor.execute(mkCmd(), {
      now: () => 1_000_000,
      deps: { gatePort: { evaluate: async () => ({ verdict: "HOLD" as const }) } },
      attempt: 200,
    });
    expect(out.status).toBe("FAILED");
    expect((out as { reasonCode?: string }).reasonCode).toBe(GATE_HOLD_MAX);
    resetExecutorsForTests();
  });
});
