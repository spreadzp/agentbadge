/**
 * SLICE-245-7 (EPIC-245, D-245-Q10): SupplyChainExecutorAdapter —
 * the first domain executor. Maps ExecutionCommand payloads onto the
 * EXISTING econ-ledger supply-chain functions — no rewrite:
 *   offer→createShipment (client=caller's eip155) · accept→acceptShipment
 *   handoff→handoffHop (counterparty=plan receiver)
 *   settle→settleHop (amount+receiver=plan, H-6) · verify→verifyHop
 *
 * Binding model (245-9 audit H-6): money fields are NEVER taken from
 * caller payload — the adapter reads the plan (`shipmentState`) and
 * passes plan-derived receiver/amount to the domain; payload carries
 * only routing ids (shipmentId, hopIndex, evidence). The actor's 0x
 * identity is the eip155:<chain>/wallet externalReference — the same
 * extractor the auth layer compares against (audit C-1).
 *
 * Boundary errors → REJECTED (a denial leg, never a failure mark on
 * the step — audit H-3); wiring absence → FAILED; domain throws →
 * typed FAILED (ShipmentOrderError → SC_ORDER_GUARD verbatim-bounded).
 *
 * (adapters/ is exempt from the kernel purity scan — it may import
 * the domain + @agentbadge/database types.)
 */
import { z } from "zod";
import {
  acceptShipment,
  createShipment,
  handoffHop,
  settleHop,
  verifyHop,
} from "../../econ-ledger/supply-chain/shipment";
import { shipmentState, ShipmentOrderError } from "../../econ-ledger/supply-chain/state";
import type { HopSpec, ShipmentDeps } from "../../econ-ledger/supply-chain/types";
import type { ExecutionCommand } from "../commands";
import type { ActorRef } from "../types";
import { isWalletRef } from "../checks-actors";
import {
  AcceptPayload,
  HandoffPayload,
  OfferPayload,
  SettlePayload,
  VerifyPayload,
} from "./sc-payloads";
import type {
  ExecutorContext,
  ExecutionOutcome,
  ExecutorPort,
} from "../ports";

export const SC_STEP_TYPES = [
  "supply-chain.offer",
  "supply-chain.accept",
  "supply-chain.handoff",
  "supply-chain.settle",
  "supply-chain.verify",
] as const;
export type ScStepType = (typeof SC_STEP_TYPES)[number];

export const SC_INVALID_PAYLOAD = "SC_INVALID_PAYLOAD";
export const SC_ACTOR_UNRESOLVED = "SC_ACTOR_UNRESOLVED";
export const SC_EXECUTOR_UNCONFIGURED = "SC_EXECUTOR_UNCONFIGURED";
export const SC_HOP_SCOPE = "SC_HOP_SCOPE";
export const SC_PLAN_UNRESOLVED = "SC_PLAN_UNRESOLVED";
export const SC_ORDER_GUARD = "SC_ORDER_GUARD";
export const SC_DOMAIN_ERROR = "SC_DOMAIN_ERROR";

// ---------- helpers ----------

const fail = (reasonCode: string, message: string): ExecutionOutcome => ({
  status: "FAILED",
  reasonCode,
  message: message.slice(0, 400),
});
const reject = (reasonCode: string, message: string): ExecutionOutcome => ({
  status: "REJECTED",
  reasonCode,
  message: message.slice(0, 400),
});

/**
 * Caller's 0x identity — the eip155:<chain>/wallet externalReference
 * only (245-9 audit C-1): the walletRef shape the auth layer produces,
 * so "verified actor" and "money actor" can never diverge.
 */
export function evmAddressOf(actor: ActorRef): `0x${string}` | undefined {
  for (const r of actor.externalReferences) {
    if (isWalletRef(r)) return r.value as `0x${string}`;
  }
  return undefined;
}

function shipmentDeps(ctx: ExecutorContext): ShipmentDeps | undefined {
  return (ctx.deps as { shipment?: ShipmentDeps }).shipment;
}

function invalid(
  stepType: string,
  issues: z.ZodError,
): ExecutionOutcome {
  const msg = issues.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".")}: ${i.message}`)
    .join("; ");
  return reject(SC_INVALID_PAYLOAD, `${stepType} payload: ${msg}`);
}

/** Per-hop workflows pin the hop in step.config — a command naming a
 *  different hop is a scope violation (audit H-1). */
function hopScopeOk(
  ctx: ExecutorContext,
  hopIndex: number,
): ExecutionOutcome | null {
  const pinned = ctx.step?.config?.hopIndex;
  if (pinned !== undefined && pinned !== hopIndex) {
    return reject(
      SC_HOP_SCOPE,
      `step "${ctx.step?.stepId}" is scoped to hop ${String(pinned)}, payload says ${hopIndex}`,
    );
  }
  return null;
}

type PlanHop = { receiver?: string; planAmountUsdc?: string } | undefined;

async function planHop(
  deps: ShipmentDeps,
  shipmentId: string,
  hopIndex: number,
): Promise<PlanHop> {
  const { hops } = await shipmentState(deps.ledger, shipmentId, { light: true });
  return hops.find((h) => h.hopIndex === hopIndex);
}

async function run(
  stepType: ScStepType,
  command: ExecutionCommand,
  ctx: ExecutorContext,
): Promise<ExecutionOutcome> {
  const deps = shipmentDeps(ctx);
  if (!deps?.ledger) {
    return fail(SC_EXECUTOR_UNCONFIGURED, "deps.shipment.ledger is not configured");
  }
  // Every leg needs the caller's onchain identity — offer's client IS
  // the actor now (audit H-6: no client field travels in payload).
  const actor = evmAddressOf(command.actorRef);
  if (!actor) {
    return reject(
      SC_ACTOR_UNRESOLVED,
      "command.actorRef carries no eip155 wallet externalReference",
    );
  }
  try {
    switch (stepType) {
      case "supply-chain.offer": {
        const p = OfferPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const r = await createShipment(
          {
            shipmentId: p.data.shipmentId,
            client: actor,
            hops: p.data.hops as HopSpec[],
          },
          deps,
        );
        return { status: "DONE", result: { shipmentId: r.shipmentId, jobs: r.jobs } };
      }
      case "supply-chain.accept": {
        const p = AcceptPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        await acceptShipment(
          p.data.shipmentId, p.data.hopIndex, p.data.offerRef, actor, deps,
        );
        return { status: "DONE", result: { accepted: p.data.hopIndex } };
      }
      case "supply-chain.handoff": {
        const p = HandoffPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        const hop = await planHop(deps, p.data.shipmentId, p.data.hopIndex);
        if (!hop?.receiver) {
          return reject(
            SC_PLAN_UNRESOLVED,
            `hop ${p.data.hopIndex} receiver not derivable from the plan`,
          );
        }
        await handoffHop(
          p.data.shipmentId,
          p.data.hopIndex,
          {
            ...(p.data.deliverableHash
              ? { deliverableHash: p.data.deliverableHash as `0x${string}` }
              : {}),
            ...(p.data.proofOfDelivery
              ? { proofOfDelivery: p.data.proofOfDelivery }
              : {}),
          },
          actor,
          hop.receiver as `0x${string}`,
          deps,
          p.data.epcis,
          p.data.roles,
          p.data.evidenceRefs,
        );
        return { status: "DONE", result: { handedOff: p.data.hopIndex } };
      }
      case "supply-chain.settle": {
        const p = SettlePayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        if (!deps.executor) {
          return fail(
            SC_EXECUTOR_UNCONFIGURED,
            "deps.shipment.executor is required for supply-chain.settle",
          );
        }
        const hop = await planHop(deps, p.data.shipmentId, p.data.hopIndex);
        if (!hop?.receiver || !hop.planAmountUsdc) {
          return reject(
            SC_PLAN_UNRESOLVED,
            `hop ${p.data.hopIndex} receiver/amount not derivable from the plan`,
          );
        }
        await settleHop(
          p.data.shipmentId,
          p.data.hopIndex,
          hop.planAmountUsdc,
          actor,
          hop.receiver as `0x${string}`,
          deps as ShipmentDeps & {
            executor: NonNullable<ShipmentDeps["executor"]>;
          },
          { ...(p.data.rail ? { rail: p.data.rail } : {}) },
        );
        return { status: "DONE", result: { settled: p.data.hopIndex } };
      }
      case "supply-chain.verify": {
        const p = VerifyPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        const hop = await planHop(deps, p.data.shipmentId, p.data.hopIndex);
        if (!hop?.receiver) {
          return reject(
            SC_PLAN_UNRESOLVED,
            `hop ${p.data.hopIndex} receiver not derivable from the plan`,
          );
        }
        const { outcome: _o, shipmentId: _s, hopIndex: _h, ...extra } = p.data;
        await verifyHop(
          p.data.shipmentId,
          p.data.hopIndex,
          p.data.outcome,
          actor,
          hop.receiver as `0x${string}`,
          deps,
          extra as Parameters<typeof verifyHop>[6],
        );
        return { status: "DONE", result: { verified: p.data.hopIndex, outcome: p.data.outcome } };
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(
      e instanceof ShipmentOrderError ? SC_ORDER_GUARD : SC_DOMAIN_ERROR,
      msg,
    );
  }
}

export const supplyChainExecutorAdapter: ExecutorPort = {
  stepTypes: SC_STEP_TYPES,
  domain: "supply-chain",
  async execute(command, ctx) {
    // stepType rides the resolved workflow step (dispatch→checks→ctx),
    // not the command — a stepType outside the closed set reaching
    // here is a registry wiring bug, fail closed.
    const st = ctx.step?.stepType;
    if (!(SC_STEP_TYPES as readonly string[]).includes(String(st))) {
      return reject(
        SC_INVALID_PAYLOAD,
        `stepType "${String(st)}" is not served by the supply-chain adapter`,
      );
    }
    return run(st as ScStepType, command, ctx);
  },
};
