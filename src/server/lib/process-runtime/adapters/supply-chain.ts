/**
 * SLICE-245-7 (EPIC-245, D-245-Q10): SupplyChainExecutorAdapter —
 * the first domain executor. Maps ExecutionCommand payloads onto the
 * EXISTING econ-ledger supply-chain functions — no rewrite:
 *   offer→createShipment (client=caller's eip155) · accept→acceptShipment
 *   handoff→handoffHop · settle→settleHop · verify→verifyHop
 *   (money fields always from the plan, never the payload)
 *
 * Binding model (245-9 audit H-6 / R2 H-3): money fields are NEVER
 * taken from caller payload — the adapter reads the plan
 * (`shipmentState`); shipmentId binds to the instance's start
 * context, not to the command. The acting 0x identity is the CHECKED
 * wallet (ctx.matchedWallet — R2 H-1). Idempotency (R2 H-2): each
 * leg reconciles against the derived shipment state first — an
 * effect that already committed resolves DONE without re-calling
 * domain (sc-state.ts holds the helpers). Boundary errors + domain
 * guard refusals (ShipmentOrderError) → REJECTED — a refusal, never
 * a failure mark; a post-effect ledger failure lands FAILED +
 * needsReconcile (R8 M-2); only unknown state stays FAILED (R2 H-4).
 * (adapters/ is exempt from the kernel purity scan — domain imports OK.)
 */
import {
  acceptShipment,
  createShipment,
  handoffHop,
  settleHop,
  verifyHop,
} from "../../econ-ledger/supply-chain/shipment";
import { ShipmentEvidenceUnavailableError, ShipmentLedgerAppendError, ShipmentOrderError } from "../../econ-ledger/supply-chain/state";
import type { HopSpec, ShipmentDeps } from "../../econ-ledger/supply-chain/types";
import type { ExecutionCommand } from "../commands";
import {
  AcceptPayload,
  HandoffPayload,
  OfferPayload,
  SettlePayload,
  VerifyPayload,
} from "./sc-payloads";
import {
  aborted,
  boundShipmentId,
  evmAddressOf,
  expectedHops,
  failOutcome,
  hopScopeOk,
  invalid,
  readState,
  reconciled,
  rejectOutcome,
  SC_INVALID_PAYLOAD,
  SC_PLAN_UNRESOLVED,
  type ScStepType,
} from "./sc-state";
import type { ExecutorContext, ExecutionOutcome, ExecutorPort } from "../ports";

export const SC_STEP_TYPES = [
  "supply-chain.offer",
  "supply-chain.accept",
  "supply-chain.handoff",
  "supply-chain.settle",
  "supply-chain.verify",
] as const;
export const SC_ACTOR_UNRESOLVED = "SC_ACTOR_UNRESOLVED";
export const SC_EXECUTOR_UNCONFIGURED = "SC_EXECUTOR_UNCONFIGURED";
export const SC_ORDER_GUARD = "SC_ORDER_GUARD";
export const SC_DOMAIN_ERROR = "SC_DOMAIN_ERROR";
export const SC_LEDGER_APPEND_FAILED = "SC_LEDGER_APPEND_FAILED";
export const SC_CHAIN_EVIDENCE_UNAVAILABLE = "SC_CHAIN_EVIDENCE_UNAVAILABLE";
export const SC_HOP_COUNT = "SC_HOP_COUNT";
export {
  evmAddressOf,
  SC_EFFECT_FOREIGN,
  SC_HOP_SCOPE,
  SC_HOP_UNPINNED,
  SC_INVALID_PAYLOAD,
  SC_PLAN_UNRESOLVED,
  SC_SHIPMENT_MISMATCH,
  SC_SHIPMENT_UNBOUND,
} from "./sc-state";

const planUnresolved = (hopIndex: number, what: string) =>
  rejectOutcome(
    SC_PLAN_UNRESOLVED,
    `hop ${hopIndex} ${what} not derivable from the plan`,
  );

async function run(
  stepType: ScStepType,
  command: ExecutionCommand,
  ctx: ExecutorContext,
): Promise<ExecutionOutcome> {
  const deps = (ctx.deps as { shipment?: ShipmentDeps }).shipment;
  if (!deps?.ledger) {
    return failOutcome(
      SC_EXECUTOR_UNCONFIGURED,
      "deps.shipment.ledger is not configured",
    );
  }
  // Acting identity = the CHECKED wallet ONLY (R3 H-4 — no actorRef fallback).
  const actor = evmAddressOf(command.actorRef, ctx);
  if (!actor) {
    return rejectOutcome(
      SC_ACTOR_UNRESOLVED,
      "command carries no checked wallet — ownership leg must match a deployment-chain wallet",
    );
  }
  if (ctx.signal?.aborted) return aborted();
  try {
    switch (stepType) {
      case "supply-chain.offer": {
        const p = OfferPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const bound = boundShipmentId(ctx, p.data.shipmentId);
        if ("denied" in bound) return bound.denied;
        const expected = expectedHops(ctx);
        if (expected !== undefined && p.data.hops.length !== expected) {
          return rejectOutcome(
            SC_HOP_COUNT,
            `workflow ${ctx.instance?.version} expects ${expected} hops, offer carries ${p.data.hops.length}`,
          );
        }
        const rs = await readState(deps, bound.id, ctx.now);
        if ("deferred" in rs) return rs.deferred;
        const r0 = reconciled(
          stepType,
          rs.state,
          actor,
          undefined,
          expected,
          p.data.hops,
        );
        if (r0) return r0;
        if (ctx.signal?.aborted) return aborted();
        const r = await createShipment(
          {
            shipmentId: bound.id,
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
        const bound = boundShipmentId(ctx, p.data.shipmentId);
        if ("denied" in bound) return bound.denied;
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        const rs = await readState(deps, bound.id, ctx.now);
        if ("deferred" in rs) return rs.deferred;
        const r0 = reconciled(stepType, rs.state, actor, p.data.hopIndex);
        if (r0) return r0;
        if (ctx.signal?.aborted) return aborted();
        await acceptShipment(bound.id, p.data.hopIndex, p.data.offerRef, actor, deps);
        return { status: "DONE", result: { accepted: p.data.hopIndex } };
      }
      case "supply-chain.handoff": {
        const p = HandoffPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const bound = boundShipmentId(ctx, p.data.shipmentId);
        if ("denied" in bound) return bound.denied;
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        const rs = await readState(deps, bound.id, ctx.now);
        if ("deferred" in rs) return rs.deferred;
        const r0 = reconciled(stepType, rs.state, actor, p.data.hopIndex);
        if (r0) return r0;
        const hop = rs.state?.hops.find((h) => h.hopIndex === p.data.hopIndex);
        if (!hop?.receiver) return planUnresolved(p.data.hopIndex, "receiver");
        if (ctx.signal?.aborted) return aborted();
        await handoffHop(
          bound.id,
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
        if (!deps.executor) {
          // Wiring absence dominates scope/binding outcomes (R2).
          return failOutcome(
            SC_EXECUTOR_UNCONFIGURED,
            "deps.shipment.executor is required for supply-chain.settle",
          );
        }
        const bound = boundShipmentId(ctx, p.data.shipmentId);
        if ("denied" in bound) return bound.denied;
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        const rs = await readState(deps, bound.id, ctx.now);
        if ("deferred" in rs) return rs.deferred;
        const r0 = reconciled(stepType, rs.state, actor, p.data.hopIndex);
        if (r0) return r0;
        const hop = rs.state?.hops.find((h) => h.hopIndex === p.data.hopIndex);
        if (!hop?.receiver || !hop.planAmountUsdc) {
          return planUnresolved(p.data.hopIndex, "receiver/amount");
        }
        if (ctx.signal?.aborted) return aborted();
        // R6 H-4/R7 M-2: step op identity (impls dedup on jobId).
        const settleOpts = {
          ...(p.data.rail ? { rail: p.data.rail } : {}),
          ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
          ...(ctx.chainEffectIntents ? { intents: ctx.chainEffectIntents } : {}),
          ...(ctx.recordChainEffectIntent ? { record: ctx.recordChainEffectIntent } : {}),
        };
        await settleHop(
          bound.id, p.data.hopIndex, hop.planAmountUsdc, actor,
          hop.receiver as `0x${string}`,
          deps as ShipmentDeps & { executor: NonNullable<ShipmentDeps["executor"]> },
          settleOpts,
        );
        return { status: "DONE", result: { settled: p.data.hopIndex } };
      }
      case "supply-chain.verify": {
        const p = VerifyPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const bound = boundShipmentId(ctx, p.data.shipmentId);
        if ("denied" in bound) return bound.denied;
        const scoped = hopScopeOk(ctx, p.data.hopIndex);
        if (scoped) return scoped;
        const rs = await readState(deps, bound.id, ctx.now);
        if ("deferred" in rs) return rs.deferred;
        const r0 = reconciled(stepType, rs.state, actor, p.data.hopIndex);
        if (r0) return r0;
        const hop = rs.state?.hops.find((h) => h.hopIndex === p.data.hopIndex);
        if (!hop?.receiver) return planUnresolved(p.data.hopIndex, "receiver");
        if (ctx.signal?.aborted) return aborted();
        const { outcome: _o, shipmentId: _s, hopIndex: _h, ...extra } = p.data;
        await verifyHop(
          bound.id,
          p.data.hopIndex,
          p.data.outcome,
          actor,
          hop.receiver as `0x${string}`,
          deps,
          extra as Parameters<typeof verifyHop>[6],
        );
        return {
          status: "DONE",
          result: { verified: p.data.hopIndex, outcome: p.data.outcome },
        };
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // GUARD refusals → REJECTED (retry with corrected command);
    // post-effect ledger failure → FAILED + needsReconcile (R8 M-2 —
    // a retryable root, never CANCELLED which nothing re-drives);
    // FAILED is reserved for effect-state-unknown (R2 H-4).
    if (e instanceof ShipmentLedgerAppendError) {
      return failOutcome(SC_LEDGER_APPEND_FAILED, msg, {
        needsReconcile: true,
      });
    }
    if (e instanceof ShipmentEvidenceUnavailableError) {
      return failOutcome(SC_CHAIN_EVIDENCE_UNAVAILABLE, msg, {
        needsReconcile: true,
      });
    }
    if (e instanceof ShipmentOrderError) {
      return rejectOutcome(SC_ORDER_GUARD, msg);
    }
    return failOutcome(SC_DOMAIN_ERROR, msg);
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
      return rejectOutcome(
        SC_INVALID_PAYLOAD,
        `stepType "${String(st)}" is not served by the supply-chain adapter`,
      );
    }
    return run(st as ScStepType, command, ctx);
  },
};
