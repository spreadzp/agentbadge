/**
 * SLICE-245-7 (EPIC-245, D-245-Q10): SupplyChainExecutorAdapter —
 * the first domain executor. Maps ExecutionCommand payloads onto the
 * EXISTING econ-ledger supply-chain functions — no rewrite: the
 * runtime owns orchestration+journal, the money guards stay in the
 * audited domain code.
 *
 *   supply-chain.offer   → createShipment   (spec in payload)
 *   supply-chain.accept  → acceptShipment   (actor = caller's 0x ref)
 *   supply-chain.handoff → handoffHop
 *   supply-chain.settle  → settleHop        (needs deps.shipment.executor)
 *   supply-chain.verify  → verifyHop
 *
 * ShipmentDeps ↔ ctx mapping: `ctx.deps.shipment` carries
 * { ledger, executor? } — the adapter constructs nothing itself.
 * Command actor ↔ 0x: the caller's ActorRef must carry an EVM
 * address externalReference (`value` matching 0x40-hex) — the domain
 * functions need an onchain actor; absent → SC_ACTOR_UNRESOLVED.
 *
 * Domain throws → typed FAILED: ShipmentOrderError → SC_ORDER_GUARD
 * (the guard message is journalled verbatim-bounded); anything else →
 * SC_DOMAIN_ERROR. Idempotency is layered: journal commandId dedup
 * (245-3) + domain seqFor/guards — a lease-crashed retry re-entering
 * the domain is refused by its own guards, honest either way.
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
import { ShipmentOrderError } from "../../econ-ledger/supply-chain/state";
import type { HopSpec, ShipmentDeps } from "../../econ-ledger/supply-chain/types";
import type { ExecutionCommand } from "../commands";
import type { ActorRef } from "../types";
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
export const SC_ORDER_GUARD = "SC_ORDER_GUARD";
export const SC_DOMAIN_ERROR = "SC_DOMAIN_ERROR";

// ---------- boundary payloads ----------

const EVM = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const HashOpt = z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional();

const HopSpecIn = z.object({
  receiver: EVM,
  amountUsdc: z.string().min(1).max(32),
  what: z.string().max(256).optional(),
  where: z.string().max(256).optional(),
  why: z.string().max(256).optional(),
  ttlSec: z.number().int().positive().optional(),
});

const OfferPayload = z.object({
  shipmentId: z.string().min(1).max(128),
  client: EVM,
  hops: z.array(HopSpecIn).min(1).max(64),
});
const AcceptPayload = z.object({
  shipmentId: z.string().min(1).max(128),
  hopIndex: z.number().int().min(0).max(63),
  offerRef: z.string().min(1).max(512),
});
const HandoffPayload = z.object({
  shipmentId: z.string().min(1).max(128),
  hopIndex: z.number().int().min(0).max(63),
  counterparty: EVM,
  deliverableHash: HashOpt,
  proofOfDelivery: z.string().max(8_192).optional(),
  epcis: z
    .object({
      what: z.string().max(256).optional(),
      where: z.string().max(256).optional(),
      why: z.string().max(256).optional(),
    })
    .optional(),
  roles: z.unknown().optional(),
  evidenceRefs: z.unknown().optional(),
});
const SettlePayload = z.object({
  shipmentId: z.string().min(1).max(128),
  hopIndex: z.number().int().min(0).max(63),
  amountUsdc: z.string().min(1).max(32),
  receiver: EVM,
  rail: z.enum(["x402", "escrow", "gateway", "direct", "other"]).optional(),
  chainId: z.number().int().positive().optional(),
});
const VerifyPayload = z.object({
  shipmentId: z.string().min(1).max(128),
  hopIndex: z.number().int().min(0).max(63),
  outcome: z.enum(["pass", "fail", "inconclusive"]),
  counterparty: EVM,
  deliverableHash: HashOpt,
  score: z.number().min(0).max(1_000_000).optional(),
  txHash: HashOpt,
  policyRef: z.string().max(512).optional(),
  criteriaDigest: HashOpt,
  evidenceHash: HashOpt,
  verifierVersion: z.string().max(64).optional(),
});

// ---------- helpers ----------

const fail = (reasonCode: string, message: string): ExecutionOutcome => ({
  status: "FAILED",
  reasonCode,
  message: message.slice(0, 400),
});

/** Caller's 0x identity — first address-shaped externalReference wins. */
function evmAddressOf(actor: ActorRef): `0x${string}` | undefined {
  for (const r of actor.externalReferences) {
    if (/^0x[0-9a-fA-F]{40}$/.test(r.value)) return r.value as `0x${string}`;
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
  return fail(SC_INVALID_PAYLOAD, `${stepType} payload: ${msg}`);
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
  // Domain calls need an onchain actor for every leg but offer
  // (whose client travels in the spec).
  const actor = evmAddressOf(command.actorRef);
  if (stepType !== "supply-chain.offer" && !actor) {
    return fail(
      SC_ACTOR_UNRESOLVED,
      "command.actorRef carries no 0x-address externalReference",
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
            client: p.data.client as `0x${string}`,
            hops: p.data.hops as HopSpec[],
          },
          deps,
        );
        return { status: "DONE", result: { shipmentId: r.shipmentId, jobs: r.jobs } };
      }
      case "supply-chain.accept": {
        const p = AcceptPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        await acceptShipment(
          p.data.shipmentId, p.data.hopIndex, p.data.offerRef, actor!, deps,
        );
        return { status: "DONE", result: { accepted: p.data.hopIndex } };
      }
      case "supply-chain.handoff": {
        const p = HandoffPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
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
          actor!,
          p.data.counterparty as `0x${string}`,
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
          return fail(
            SC_EXECUTOR_UNCONFIGURED,
            "deps.shipment.executor is required for supply-chain.settle",
          );
        }
        await settleHop(
          p.data.shipmentId,
          p.data.hopIndex,
          p.data.amountUsdc,
          actor!,
          p.data.receiver as `0x${string}`,
          deps as ShipmentDeps & {
            executor: NonNullable<ShipmentDeps["executor"]>;
          },
          { ...(p.data.rail ? { rail: p.data.rail } : {}), ...(p.data.chainId ? { chainId: p.data.chainId } : {}) },
        );
        return { status: "DONE", result: { settled: p.data.hopIndex } };
      }
      case "supply-chain.verify": {
        const p = VerifyPayload.safeParse(command.payload);
        if (!p.success) return invalid(stepType, p.error);
        const { outcome: _o, counterparty: _c, shipmentId: _s, hopIndex: _h, ...extra } = p.data;
        await verifyHop(
          p.data.shipmentId,
          p.data.hopIndex,
          p.data.outcome,
          actor!,
          p.data.counterparty as `0x${string}`,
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
      return fail(
        SC_INVALID_PAYLOAD,
        `stepType "${String(st)}" is not served by the supply-chain adapter`,
      );
    }
    return run(st as ScStepType, command, ctx);
  },
};
