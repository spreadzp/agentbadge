/**
 * SLICE-245-8 (EPIC-245): e2e dogfood — a 3-hop shipment driven
 * entirely through ExecutionCommands (never direct domain calls).
 *
 * Workflow per hop: accept-i → handoff-i → gate-i → settle-i →
 * verify-i, chained linearly after a single offer step. Business
 * truth asserted against the LEDGER (ADR-03); the journal is tech
 * state and never enters the replay comparison.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryEconLedgerStore,
  InMemoryJournalStore,
} from "@agentbadge/database";
import { randomUUID } from "node:crypto";

import type {
  ActorRef,
  ExecutionCommand,
  RuntimeProcessStep,
  RuntimeWorkflowDefinition,
} from "../../src/server/lib/process-runtime/index.js";
import { dispatch } from "../../src/server/lib/process-runtime/dispatch.js";
import { sweepOnce, type SweeperDeps } from "../../src/server/lib/process-runtime/sweeper.js";
import {
  getProcess,
  journalInstancePort,
  startProcess,
  type ProcessRuntimeDeps,
} from "../../src/server/lib/process-runtime/instance.js";
import {
  registerExecutor,
  resolveExecutor,
} from "../../src/server/lib/process-runtime/executors.js";
import { registerDefinition } from "../../src/server/lib/process-runtime/workflows/registry.js";
import "../../src/server/lib/process-runtime/steps/index.js";
import { supplyChainExecutorAdapter } from "../../src/server/lib/process-runtime/adapters/supply-chain.js";
import { shipmentState } from "../../src/server/lib/econ-ledger/supply-chain/shipment.js";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor.js";
import type { GatePort } from "../../src/server/lib/process-runtime/ports.js";
import { makeChain } from "../supply-chain/helpers/chain-fixture.js";

const CLIENT = ("0x" + "aa".repeat(20)) as `0x${string}`;
const RCV = (i: number) =>
  ("0x" + (0xbb + i).toString(16).padStart(2, "0").repeat(20)) as `0x${string}`;

const actorOf = (addr: `0x${string}`): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: "eip155:5042002", referenceType: "wallet", value: addr },
  ],
});

let T = 1_000_000;

/** Per-hop linear workflow: offer → for each hop i the five-leg chain. */
function scHopsWorkflow(
  id: string,
  nHops: number,
  extra?: (steps: RuntimeProcessStep[], last: string) => void,
): RuntimeWorkflowDefinition {
  const steps: RuntimeProcessStep[] = [
    { stepId: "offer", stepType: "supply-chain.offer", dependsOn: [], policyRefs: [] },
  ];
  let prev = "offer";
  for (let i = 0; i < nHops; i++) {
    for (const t of ["accept", "handoff", "gate", "settle", "verify"] as const) {
      const stepId = `${t}-${i}`;
      const stepType = t === "gate" ? "system.gate" : `supply-chain.${t}`;
      // config.hopIndex pins the hop — the adapter rejects a payload
      // naming another hop (245-9 audit H-1).
      steps.push({ stepId, stepType, dependsOn: [prev], policyRefs: [], config: { hopIndex: i } });
      prev = stepId;
    }
  }
  extra?.(steps, prev);
  return { workflowId: id, version: "1.0.0", domain: "supply-chain", steps };
}

const releaseGate: GatePort = {
  async evaluate() {
    return { verdict: "RELEASE" };
  },
};

interface Harness {
  deps: SweeperDeps & ProcessRuntimeDeps;
  journal: InMemoryJournalStore;
  ledger: InMemoryEconLedgerStore;
  wf: RuntimeWorkflowDefinition;
  drive: (
    pid: string,
    stepId: string,
    payload: Record<string, unknown>,
    actor?: ActorRef,
  ) => Promise<import("../../src/server/lib/process-runtime/dispatch.js").DispatchOutcome>;
}

function harness(wf: RuntimeWorkflowDefinition): Harness {
  const journal = new InMemoryJournalStore();
  const ledger = new InMemoryEconLedgerStore();
  const executor = new InMemoryHopExecutor();
  const resolveWorkflow = (id: string, v: string) =>
    id === wf.workflowId && v === wf.version ? wf : undefined;
  const deps = {
    journal,
    instances: journalInstancePort(journal, resolveWorkflow),
    resolveWorkflow,
    resolveExecutor,
    now: () => T,
    // Multi-actor custody chain (R3 H-1): explicitly unconstrained
    // BUT still checked — the {any} verdict lets any wallet drive,
    // while the money leg still binds matchedWallet to the caller.
    // R4 M-10: {any} requires a documented reason.
    expectedActor: () => ({ kind: "any" as const, reason: "multi-actor custody e2e" }),
    // R3 H-5: seam required — test posture trusts the asserted ref.
    authenticateActor: (raw: unknown) =>
      (raw as { actorRef: ActorRef }).actorRef,
    allowVolatileJournal: true, // M-10 opt-out: test journal is in-memory
    // R3 M-9: executors see only this record (+ kernel fields).
    executorDeps: {
      shipment: { ledger, executor },
      gatePort: releaseGate,
    },
    // R3 H-5: required startProcess seams — open test posture.
    authorizeStart: () => ({ ok: true as const }),
    resolveStartVersion: () => undefined,
  } as unknown as SweeperDeps & ProcessRuntimeDeps;
  const drive: Harness["drive"] = (pid, stepId, payload, actor) =>
    dispatch(
      {
        commandId: randomUUID(),
        processInstanceId: pid,
        stepId,
        kind: "CompleteStep",
        payload,
        actorRef: actor ?? actorOf(CLIENT),
        issuedAt: new Date(T).toISOString(),
      },
      deps,
    );
  return { deps, journal, ledger, wf, drive };
}

/** The shipment legs for hop i — payload + actor per step. */
function hopLegs(shipmentId: string, i: number, nHops: number) {
  return [
    {
      stepId: `accept-${i}`,
      payload: { shipmentId, hopIndex: i, offerRef: "offer-1" },
      actor: actorOf(RCV(i)),
    },
    {
      stepId: `handoff-${i}`,
      // counterparty is the plan receiver — derived, never payload (H-6).
      payload: { shipmentId, hopIndex: i, proofOfDelivery: `pod-${i}` },
      actor: actorOf(i === 0 ? CLIENT : RCV(i - 1)),
    },
    { stepId: `gate-${i}`, payload: {}, actor: actorOf(CLIENT) },
    {
      stepId: `settle-${i}`,
      // amount+receiver come from the plan via shipmentState.
      payload: { shipmentId, hopIndex: i, rail: "escrow" },
      actor: actorOf(CLIENT),
    },
    {
      stepId: `verify-${i}`,
      payload: { shipmentId, hopIndex: i, outcome: "pass", score: 1 },
      actor: actorOf(i + 1 < nHops ? RCV(i + 1) : CLIENT),
    },
  ];
}

registerExecutor(supplyChainExecutorAdapter);

describe("S-R1: 3-hop lifecycle via commands only (245-8)", () => {
  it("ledger state identical to a direct makeChain lifecycle", async () => {
    T = 1_000_000;
    const wf = scHopsWorkflow("sc-e2e", 3);
    const h = harness(wf);
    const pid = "proc-r1";
    const shp = "shp-e2e-r1";
    await startProcess(
      // R4 H-4: a supply-chain process must bind its shipment at start.
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: shp } },
      h.deps,
    );
    const offer = await h.drive(pid, "offer", {
      shipmentId: shp,
      hops: [0, 1, 2].map((i) => ({ receiver: RCV(i), amountUsdc: "10" })),
    });
    expect(offer.status).toBe("DONE");
    for (let i = 0; i < 3; i++) {
      for (const leg of hopLegs(shp, i, 3)) {
        const out = await h.drive(pid, leg.stepId, leg.payload, leg.actor);
        expect(out.status).toBe("DONE");
      }
    }
    const view = await getProcess(pid, h.deps);
    expect(view?.instance.status).toBe("COMPLETED");

    // Direct-call baseline — same shape on an independent ledger.
    const direct = await makeChain({ hops: 3, shipmentId: "shp-direct", lifecycle: "verified" });
    const directKinds = (await direct.state()).events.map((e) => e.kind);
    const e2eKinds = (await shipmentState(h.ledger, shp)).events.map((e) => e.kind);
    expect(e2eKinds).toEqual(directKinds);
    expect(e2eKinds).toEqual([
      "work_offer",
      ...Array.from({ length: 3 }, () => ["work_accept", "handoff", "pay", "verify"]).flat(),
    ]);
  });
});

describe("S-R2: durable system.wait inside a running process (245-8)", () => {
  it("process stalls on wait, sweeper wakes it, settle proceeds", async () => {
    T = 1_000_000;
    // Insert a wait step between handoff-0 and gate-0 by handcrafting
    // the workflow: offer → accept-0 → handoff-0 → wait-0 → gate-0 → settle-0 → verify-0.
    const wf: RuntimeWorkflowDefinition = {
      workflowId: "sc-e2e-wait",
      version: "1.0.0",
      domain: "supply-chain",
      steps: [
        { stepId: "offer", stepType: "supply-chain.offer", dependsOn: [], policyRefs: [] },
        { stepId: "accept-0", stepType: "supply-chain.accept", dependsOn: ["offer"], policyRefs: [], config: { hopIndex: 0 } },
        { stepId: "handoff-0", stepType: "supply-chain.handoff", dependsOn: ["accept-0"], policyRefs: [], config: { hopIndex: 0 } },
        {
          stepId: "wait-0",
          stepType: "system.wait",
          dependsOn: ["handoff-0"],
          policyRefs: [],
          config: { until: new Date(1_000_000 + 60_000).toISOString() },
        },
        { stepId: "settle-0", stepType: "supply-chain.settle", dependsOn: ["wait-0"], policyRefs: [], config: { hopIndex: 0 } },
        { stepId: "verify-0", stepType: "supply-chain.verify", dependsOn: ["settle-0"], policyRefs: [], config: { hopIndex: 0 } },
      ],
    };
    const h = harness(wf);
    const pid = "proc-wait";
    const shp = "shp-e2e-wait";
    await startProcess(
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: shp } },
      h.deps,
    );
    await h.drive(pid, "offer", {
      shipmentId: shp,
      hops: [{ receiver: RCV(0), amountUsdc: "10" }],
    });
    await h.drive(pid, "accept-0", { shipmentId: shp, hopIndex: 0, offerRef: "o" }, actorOf(RCV(0)));
    await h.drive(pid, "handoff-0", { shipmentId: shp, hopIndex: 0 });
    const w = await h.drive(pid, "wait-0", { until: new Date(T - 1).toISOString() });
    expect(w.status).toBe("PENDING");
    // Settle cannot jump the wait — kernel ordering.
    const early = await h.drive(
      pid,
      "settle-0",
      { shipmentId: shp, hopIndex: 0 },
    );
    expect(early.status).toBe("DENIED");
    T += 61_000;
    const res = await sweepOnce(h.deps);
    expect(res.dispatched).toBe(1);
    const s = await h.drive(
      pid,
      "settle-0",
      { shipmentId: shp, hopIndex: 0 },
    );
    expect(s.status).toBe("DONE");
    const v = await h.drive(
      pid,
      "verify-0",
      { shipmentId: shp, hopIndex: 0, outcome: "pass" },
    );
    expect(v.status).toBe("DONE");
    expect((await getProcess(pid, h.deps))?.instance.status).toBe("COMPLETED");
  });
});

describe("S-R3: terminal timeout step → FAILED + journalled reason (245-8)", () => {
  it("armed deadline fires with no timeout path → STEP_TIMEOUT, instance FAILED", async () => {
    T = 1_000_000;
    const wf = scHopsWorkflow("sc-e2e-timeout", 0, (steps, last) => {
      steps.push({
        stepId: "watchdog",
        stepType: "system.timeout",
        dependsOn: [last],
        policyRefs: [],
        config: { deadline: new Date(1_000_000 + 30_000).toISOString() },
      });
    });
    const h = harness(wf);
    const pid = "proc-to";
    const shp = "shp-e2e-to";
    await startProcess(
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: shp } },
      h.deps,
    );
    await h.drive(pid, "offer", {
      shipmentId: shp,
      hops: [{ receiver: RCV(0), amountUsdc: "10" }],
    });
    const t = await h.drive(pid, "watchdog", { deadline: new Date(T - 1).toISOString() });
    expect(t.status).toBe("PENDING"); // armed
    T += 31_000;
    await sweepOnce(h.deps);
    const row = (await h.journal.listByInstance(pid)).find((r) => r.stepId === "watchdog");
    expect(row?.status).toBe("FAILED");
    expect(row?.lastError).toMatch(/STEP_TIMEOUT/);
    expect((await getProcess(pid, h.deps))?.instance.status).toBe("FAILED");
  });
});

describe("S-R4: two concurrent instances — no cross-talk (245-8)", () => {
  it("parallel drive of proc-a/proc-b serializes per instance, both complete", async () => {
    T = 1_000_000;
    const wf = scHopsWorkflow("sc-e2e", 1);
    const h = harness(wf);
    for (const [pid, shp] of [["proc-a", "shp-a"], ["proc-b", "shp-b"]] as const) {
      await startProcess(
        { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: shp } },
        h.deps,
      );
    }
    const run = async (pid: string, shp: string) => {
      await h.drive(pid, "offer", {
        shipmentId: shp,
        hops: [{ receiver: RCV(0), amountUsdc: "10" }],
      });
      for (const leg of hopLegs(shp, 0, 1)) {
        const out = await h.drive(pid, leg.stepId, leg.payload, leg.actor);
        expect(out.status).toBe("DONE");
      }
    };
    await Promise.all([run("proc-a", "shp-a"), run("proc-b", "shp-b")]);
    for (const pid of ["proc-a", "proc-b"]) {
      expect((await getProcess(pid, h.deps))?.instance.status).toBe("COMPLETED");
    }
    // No cross-talk: each shipment's stream is exactly its own 5 events.
    for (const [shp, n] of [["shp-a", 5], ["shp-b", 5]] as const) {
      expect((await shipmentState(h.ledger, shp)).events).toHaveLength(n);
    }
  });
});

describe("S-R5: crash-recovery through the sweeper (245-8)", () => {
  it("zombie settle-0 lease → sweep recovers → process completes", async () => {
    T = 1_000_000;
    const wf = scHopsWorkflow("sc-e2e", 1);
    const h = harness(wf);
    const pid = "proc-crash";
    const shp = "shp-e2e-crash";
    await startProcess(
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: shp } },
      h.deps,
    );
    await h.drive(pid, "offer", {
      shipmentId: shp,
      hops: [{ receiver: RCV(0), amountUsdc: "10" }],
    });
    await h.drive(pid, "accept-0", { shipmentId: shp, hopIndex: 0, offerRef: "o" }, actorOf(RCV(0)));
    await h.drive(pid, "handoff-0", { shipmentId: shp, hopIndex: 0 });
    await h.drive(pid, "gate-0", {});
    // Crash: settle-0 command journalled + claimed, then "process died".
    const settleCmd: ExecutionCommand = {
      commandId: randomUUID(),
      processInstanceId: pid,
      stepId: "settle-0",
      kind: "CompleteStep",
      payload: { shipmentId: shp, hopIndex: 0 },
      actorRef: actorOf(CLIENT),
      issuedAt: new Date(T).toISOString(),
    };
    await h.journal.insert({
      commandId: settleCmd.commandId,
      processInstanceId: pid,
      stepId: settleCmd.stepId,
      kind: settleCmd.kind,
      payload: settleCmd,
    });
    await h.journal.claim(settleCmd.commandId, { owner: "dead", untilMs: T - 1 });
    const res = await sweepOnce(h.deps);
    expect(res.recovered).toBe(1);
    T += 6_000;
    await sweepOnce(h.deps);
    const row = await h.journal.getByCommandId(settleCmd.commandId);
    expect(row?.status).toBe("DONE");
    const v = await h.drive(
      pid,
      "verify-0",
      { shipmentId: shp, hopIndex: 0, outcome: "pass" },
    );
    expect(v.status).toBe("DONE");
    expect((await getProcess(pid, h.deps))?.instance.status).toBe("COMPLETED");
    expect(
      (await shipmentState(h.ledger, shp)).events.filter((e) => e.kind === "pay"),
    ).toHaveLength(1);
  });
});

describe("negative set (245-8)", () => {
  it("unresolved stepType → EXECUTOR_UNRESOLVED deny", async () => {
    const wf: RuntimeWorkflowDefinition = {
      workflowId: "sc-bad",
      version: "1.0.0",
      domain: "supply-chain",
      steps: [{ stepId: "x", stepType: "supply-chain.nonexistent", dependsOn: [], policyRefs: [] }],
    };
    const h = harness(wf);
    await startProcess(
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: "proc-neg" },
      h.deps,
    );
    const out = await h.drive("proc-neg", "x", {});
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe("EXECUTOR_UNRESOLVED");
  });

  it("command on a COMPLETED instance → INSTANCE_NOT_ACTIVE", async () => {
    const wf: RuntimeWorkflowDefinition = {
      workflowId: "sc-mini",
      version: "1.0.0",
      domain: "supply-chain",
      steps: [{ stepId: "only", stepType: "supply-chain.offer", dependsOn: [], policyRefs: [] }],
    };
    const h = harness(wf);
    const pid = "proc-term";
    await startProcess(
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: "shp-mini" } },
      h.deps,
    );
    await h.drive(pid, "only", {
      shipmentId: "shp-mini",
      hops: [{ receiver: RCV(0), amountUsdc: "10" }],
    });
    expect((await getProcess(pid, h.deps))?.instance.status).toBe("COMPLETED");
    const out = await h.drive(pid, "only", {
      shipmentId: "shp-mini",
      hops: [{ receiver: RCV(0), amountUsdc: "10" }],
    });
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe("INSTANCE_NOT_ACTIVE");
  });

  it("dup commandId → replayed recorded outcome", async () => {
    const wf = scHopsWorkflow("sc-e2e", 1);
    const h = harness(wf);
    const pid = "proc-dup";
    await startProcess(
      { workflowId: wf.workflowId, version: wf.version, initiator: actorOf(CLIENT), processInstanceId: pid, context: { shipmentId: "shp-dup" } },
      h.deps,
    );
    const cmd: ExecutionCommand = {
      commandId: randomUUID(),
      processInstanceId: pid,
      stepId: "offer",
      kind: "CompleteStep",
      payload: {
        shipmentId: "shp-dup",
        hops: [{ receiver: RCV(0), amountUsdc: "10" }],
      },
      actorRef: actorOf(CLIENT),
      issuedAt: new Date(T).toISOString(),
    };
    const first = await dispatch(cmd, h.deps);
    const second = await dispatch(cmd, h.deps);
    expect(first.status).toBe("DONE");
    expect(second).toMatchObject({ status: "DONE", replayed: true });
    expect(
      (await shipmentState(h.ledger, "shp-dup")).events.filter((e) => e.kind === "work_offer"),
    ).toHaveLength(1);
  });

  it("cyclic workflow is refused at registration", () => {
    const cyclic: RuntimeWorkflowDefinition = {
      workflowId: "sc-cyclic",
      version: "1.0.0",
      domain: "supply-chain",
      steps: [
        { stepId: "a", stepType: "supply-chain.offer", dependsOn: ["b"], policyRefs: [] },
        { stepId: "b", stepType: "supply-chain.accept", dependsOn: ["a"], policyRefs: [] },
      ],
    };
    const r = registerDefinition(cyclic);
    expect(r.ok).toBe(false);
  });

  it("command on a missing instance → INSTANCE_NOT_FOUND", async () => {
    const h = harness(scHopsWorkflow("sc-e2e", 1));
    const out = await h.drive("proc-ghost", "offer", {
      shipmentId: "s",
      hops: [{ receiver: RCV(0), amountUsdc: "10" }],
    });
    expect(out.status).toBe("DENIED");
    expect(out.reasonCode).toBe("INSTANCE_NOT_FOUND");
  });
});
