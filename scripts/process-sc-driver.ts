/**
 * SLICE-245-10: supply-chain process driver — live testnet dogfood.
 *
 * Runs IN-PROCESS on the prod machine (fly ssh console) or locally:
 * no new HTTP surface — the driver itself is the authenticated
 * channel (it holds the machine's keys), so authenticateActor trusts
 * the ops wallet it derives from ARC_OPS_KEY. Everything else uses
 * the production wiring: real journal (DB), role-bound expectedActor,
 * the Erc8183 executor when PROCESS_SC_EXECUTOR_ENABLED.
 *
 * Dogfood posture: client AND receiver are the ops EOA — escrow pays
 * itself, gas is the only cost. Nobody else's funds are ever at risk.
 *
 *   # preflight — print resolved contour, sign nothing:
 *   bun scripts/process-sc-driver.ts boot
 *
 *   # full 1-hop lifecycle, live chain:
 *   PROCESS_RUNTIME_ENABLED=true PROCESS_RUNTIME_CHAIN_ID=5042002 \
 *   PROCESS_SC_EXECUTOR_ENABLED=true \
 *   PROCESS_SC_USDC_TOKEN=0x3600000000000000000000000000000000000000 \
 *   PROCESS_EXECUTOR_TIMEOUT_MS=480000 \
 *   bun scripts/process-sc-driver.ts run --shipment shp-dogfood-1 --amount 0.01
 *
 *   # inspect a running/finished instance:
 *   bun scripts/process-sc-driver.ts status --shipment shp-dogfood-1
 */
import { randomUUID } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { opsKey } from "../src/server/lib/eaas/keys";
import { getConfig } from "../src/config/env";
import type { ActorRef } from "../src/server/lib/process-runtime/index";
import { dispatch } from "../src/server/lib/process-runtime/dispatch";
import {
  getProcess,
  shipmentProcessInstanceId,
  startProcess,
} from "../src/server/lib/process-runtime/instance";
import {
  buildProcessRuntimeDeps,
  buildRuntimeDispatchDeps,
} from "../src/server/wiring/process-runtime-deps";
import { supplyChainExecutorAdapter } from "../src/server/lib/process-runtime/adapters/supply-chain";
import { registerExecutor } from "../src/server/lib/process-runtime/executors";
import "../src/server/lib/process-runtime/steps/index";
import { shipmentState } from "../src/server/lib/econ-ledger/supply-chain/shipment";
import { getDatabase } from "../src/server/lib/database";
import type { GatePort } from "../src/server/lib/process-runtime/ports";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const mode = process.argv[2] ?? "boot";

const fail = (msg: string): never => {
  console.error(`driver: ${msg}`);
  process.exit(1);
};

const ops = opsKey() ?? fail("ARC_OPS_KEY absent — the driver signs as ops");
const opsAddr = privateKeyToAccount(ops).address;
const chainId = getConfig().processRuntime?.chainId ?? 5042002;
// Role EOAs (245-10): the ref contract requires client!=provider!=evaluator.
// client = ops; provider/evaluator come from the SC-scoped keys — the same
// resolution the executor wiring enforces, so a missing key fails here
// before any tx is signed.
const providerKey = process.env.PROCESS_SC_PROVIDER_KEY as `0x${string}` | undefined;
const providerAddr = providerKey ? privateKeyToAccount(providerKey).address : undefined;

const actorOf = (addr: `0x${string}`): ActorRef => ({
  type: "AI_AGENT",
  externalReferences: [
    { namespace: `eip155:${chainId}`, referenceType: "wallet", value: addr },
  ],
});
const opsActor = actorOf(opsAddr);
const providerActor = providerAddr ? actorOf(providerAddr) : undefined;

/** Dogfood gate: RELEASE every hop — the quality-gate seam is a
 *  pass-through here; what we verify is the runtime+escrow path. */
const releaseGate: GatePort = {
  async evaluate() {
    return { verdict: "RELEASE", reason: "dogfood driver pass-through" };
  },
};

function buildDeps() {
  registerExecutor(supplyChainExecutorAdapter);
  const base = buildRuntimeDispatchDeps();
  return {
    ...base,
    // The driver is the authenticated channel — it runs inside the
    // machine boundary and signs with the machine key. Every command
    // carries the ops actor; ownership legs bind against the plan.
    authenticateActor: (raw: unknown) =>
      (raw as { actorRef?: ActorRef }).actorRef,
    executorDeps: {
      ...(base.executorDeps ?? {}),
      gatePort: releaseGate,
    },
  };
}

type Leg = { stepId: string; payload: Record<string, unknown>; actor: ActorRef };

function legsFor(shipmentId: string, hops: number, amount: string): Leg[] {
  const receiver = providerAddr ?? fail("PROCESS_SC_PROVIDER_KEY absent — the hop receiver is the provider EOA");
  const sfx = (base: string, i: number) => (hops === 1 ? base : `${base}-${i}`);
  const legs: Leg[] = [
    {
      stepId: "offer",
      payload: {
        shipmentId,
        hops: Array.from({ length: hops }, () => ({
          receiver,
          amountUsdc: amount,
        })),
      },
      actor: opsActor,
    },
  ];
  for (let i = 0; i < hops; i++) {
    legs.push(
      // accept signs as the receiver (provider) — custody binding in
      // the ownership leg requires the role's wallet.
      { stepId: sfx("accept", i), payload: { shipmentId, hopIndex: i, offerRef: "offer-1" }, actor: providerActor ?? opsActor },
      { stepId: sfx("handoff", i), payload: { shipmentId, hopIndex: i, proofOfDelivery: `pod-${i}` }, actor: opsActor },
      { stepId: sfx("gate", i), payload: {}, actor: opsActor },
      { stepId: sfx("settle", i), payload: { shipmentId, hopIndex: i, rail: "escrow" }, actor: opsActor },
      { stepId: sfx("verify", i), payload: { shipmentId, hopIndex: i, outcome: "pass", score: 1 }, actor: opsActor },
    );
  }
  return legs;
}

async function boot() {
  const sc = getConfig().processRuntime?.scExecutor;
  console.log("contour:");
  console.log(`  ops EOA:        ${opsAddr}`);
  console.log(`  provider EOA:   ${providerAddr ?? "MISSING — PROCESS_SC_PROVIDER_KEY unset"}`);
  console.log(`  chainId:        ${chainId}`);
  console.log(`  runtime enabled: ${getConfig().processRuntime?.enabled === true}`);
  console.log(`  executor wired:  ${sc ? "yes" : "NO — SC_EXECUTOR_UNCONFIGURED posture"}`);
  if (sc) {
    console.log(`  usdc token:     ${sc.usdcToken}`);
    console.log(`  rpc url:        ${sc.rpcUrl}`);
    console.log(`  evaluator:      ${sc.evaluator ?? "(derived from ops key at wire time)"}`);
  }
  try {
    const db = getDatabase();
    console.log(`  journal store:  ${db.processJournal ? "reachable" : "MISSING"}`);
  } catch (e) {
    console.log(`  journal store:  ERROR — ${(e as Error).message}`);
  }
}

async function run() {
  const shipmentId = arg("shipment") ?? fail("--shipment required");
  const amount = arg("amount") ?? "0.01";
  const hops = Number(arg("hops") ?? "1");
  if (!/^[a-z0-9._:-]{1,128}$/.test(shipmentId)) {
    fail("shipment id must match ^[a-z0-9._:-]{1,128}$ (canonical lowercase binding)");
  }
  const deps = buildDeps();
  const pid = shipmentProcessInstanceId(shipmentId);

  console.log(`starting ${pid} (${hops} hop(s), ${amount} USDC each, all roles = ops)`);
  const start = await startProcess(
    {
      workflowId: "supply-chain",
      version: "auto",
      initiator: opsActor,
      caller: opsActor,
      processInstanceId: pid,
      context: { shipmentId, hopCount: hops },
    },
    buildProcessRuntimeDeps(),
  );
  if (!start.ok) {
    fail(`start rejected: ${start.rejection.code} — ${start.rejection.message}`);
  }
  console.log(`  start: ok (replayed=${start.replayed})`);

  for (const leg of legsFor(shipmentId, hops, amount)) {
    const out = await dispatch(
      {
        commandId: randomUUID(),
        processInstanceId: pid,
        stepId: leg.stepId,
        kind: "CompleteStep",
        payload: leg.payload,
        actorRef: leg.actor,
        issuedAt: new Date().toISOString(),
      },
      deps,
    );
    console.log(`  ${leg.stepId}: ${out.status}${out.reasonCode ? ` (${out.reasonCode})` : ""}`);
    if (out.status !== "DONE") {
      console.error(`driver: leg ${leg.stepId} did not complete — stopping; inspect with status`);
      console.error(JSON.stringify(out, null, 2).slice(0, 2000));
      process.exit(2);
    }
  }

  const view = await getProcess(pid, deps);
  console.log(`instance status: ${view?.instance.status}`);
  const state = await shipmentState(getDatabase().econLedger, shipmentId);
  console.log(`ledger events: ${state.events.map((e) => e.kind).join(", ")}`);
  const pays = state.events.filter((e) => e.kind === "pay");
  for (const p of pays) {
    console.log(`  pay tx: ${JSON.stringify(p.payload).slice(0, 200)}`);
  }
}

async function status() {
  const shipmentId = arg("shipment") ?? fail("--shipment required");
  const deps = buildDeps();
  const pid = shipmentProcessInstanceId(shipmentId);
  const view = await getProcess(pid, deps);
  if (!view) {
    console.log(`${pid}: no instance`);
    return;
  }
  console.log(`${pid}: ${view.instance.status}, current=[${view.instance.currentSteps.join(", ")}]`);
  const state = await shipmentState(getDatabase().econLedger, shipmentId);
  console.log(`ledger events (${state.events.length}): ${state.events.map((e) => e.kind).join(", ")}`);
}

if (mode === "boot") await boot();
else if (mode === "run") await run();
else if (mode === "status") await status();
else fail(`unknown mode ${mode} — boot|run|status`);
