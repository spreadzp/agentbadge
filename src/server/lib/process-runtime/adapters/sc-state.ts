/**
 * SLICE-245-9 R2 (EPIC-245): supply-chain adapter helpers — split
 * from supply-chain.ts for the max-lines limit (same module family).
 *
 * Binding + reconciliation:
 *   boundShipmentId  — shipmentId binds to instance context, not the
 *                      caller payload (R2 H-3)
 *   hopScopeOk       — per-hop steps must pin config.hopIndex (R2 M-2)
 *   stateOf/lookup   — ledger-derived plan state (receiver/amount are
 *                      NEVER taken from caller payload — H-6)
 *   reconciled       — an effect that already committed resolves
 *                      DONE without re-calling the domain (R2 H-2)
 *   expectedHops     — hop-count binding via definition version
 */
import type { HopStatus } from "../../econ-ledger/supply-chain/types";
import { statusRank } from "../../econ-ledger/supply-chain/types";
import { shipmentState, seqFor } from "../../econ-ledger/supply-chain/state";
import type { ShipmentDeps } from "../../econ-ledger/supply-chain/types";
import type { ActorRef } from "../types";
import { walletRefsOf } from "../checks-actors";
import type { ExecutionOutcome, ExecutorContext } from "../ports";

export const SC_HOP_SCOPE = "SC_HOP_SCOPE";
export const SC_HOP_UNPINNED = "SC_HOP_UNPINNED";
export const SC_PLAN_UNRESOLVED = "SC_PLAN_UNRESOLVED";
export const SC_SHIPMENT_UNBOUND = "SC_SHIPMENT_UNBOUND";
export const SC_SHIPMENT_MISMATCH = "SC_SHIPMENT_MISMATCH";

const reject = (reasonCode: string, message: string): ExecutionOutcome => ({
  status: "REJECTED",
  reasonCode,
  message: message.slice(0, 400),
});

export type ScStepType =
  | "supply-chain.offer"
  | "supply-chain.accept"
  | "supply-chain.handoff"
  | "supply-chain.settle"
  | "supply-chain.verify";

export interface PlanHop {
  hopIndex: number;
  status: HopStatus;
  receiver?: string;
  planAmountUsdc?: string;
}

export interface State {
  hops: PlanHop[];
  client?: string;
  /** Canonical event kinds — accept dedup needs work_accept seqs (the
   *  hop status stays "offered" after accept; the event is the mark). */
  eventSeqs: string[];
}

/** Ledger-derived shipment state — null when no events exist yet. */
export async function stateOf(
  deps: ShipmentDeps,
  shipmentId: string,
): Promise<State | null> {
  try {
    const s = await shipmentState(deps.ledger, shipmentId, { light: true });
    return s.hops.length === 0 && s.client === undefined
      ? null
      : {
          hops: s.hops as PlanHop[],
          client: s.client,
          eventSeqs: s.events.map((e) => `${e.kind}:${e.seq}`),
        };
  } catch {
    return null; // shipmentState throws when no events exist
  }
}

/** shipmentId binds to the instance start context (R2 H-3): a
 *  payload id that differs is a scope violation, and a process
 *  without the binding cannot run supply-chain steps at all. */
export function boundShipmentId(
  ctx: ExecutorContext,
  payloadId: string | undefined,
): { id: string } | { denied: ExecutionOutcome } {
  const bound = ctx.instance?.context?.shipmentId;
  const id = typeof bound === "string" && bound.length > 0 ? bound : payloadId;
  if (!id) {
    return {
      denied: reject(
        SC_SHIPMENT_UNBOUND,
        "no shipmentId — neither the instance context nor the payload binds one",
      ),
    };
  }
  if (payloadId !== undefined && bound !== undefined && payloadId !== bound) {
    return {
      denied: reject(
        SC_SHIPMENT_MISMATCH,
        "payload shipmentId ≠ instance context shipmentId",
      ),
    };
  }
  return { id };
}

/** Per-hop steps must pin config.hopIndex (R2 M-2: unpinned used to
 *  fail OPEN). Mismatch → scope violation. */
export function hopScopeOk(
  ctx: ExecutorContext,
  hopIndex: number,
): ExecutionOutcome | null {
  const pinned = ctx.step?.config?.hopIndex;
  if (pinned === undefined) {
    return reject(
      SC_HOP_UNPINNED,
      `step "${ctx.step?.stepId}" carries no config.hopIndex — per-hop workflows require it`,
    );
  }
  if (pinned !== hopIndex) {
    return reject(
      SC_HOP_SCOPE,
      `step "${ctx.step?.stepId}" is scoped to hop ${String(pinned)}, payload says ${hopIndex}`,
    );
  }
  return null;
}

/** R2 H-2: reconcile against the ledger — an effect that already
 *  committed resolves DONE without touching the domain again. */
export function reconciled(
  stepType: ScStepType,
  state: State | null,
  hopIndex?: number,
): ExecutionOutcome | null {
  if (!state) return null;
  const hop =
    hopIndex === undefined
      ? undefined
      : state.hops.find((h) => h.hopIndex === hopIndex);
  switch (stepType) {
    case "supply-chain.offer":
      return state.hops.length > 0
        ? { status: "DONE", result: { reconciled: true, hops: state.hops.length } }
        : null;
    case "supply-chain.accept":
      // Accept doesn't move hop.status — the work_accept event seq is
      // the committed mark (same anchor the domain's own dedup uses).
      return state.eventSeqs.includes(`work_accept:${seqFor(hopIndex!, "accept")}`)
        ? { status: "DONE", result: { reconciled: true, accepted: hopIndex } }
        : null;
    case "supply-chain.handoff":
      return hop && statusRank(hop.status) >= statusRank("handed_off")
        ? { status: "DONE", result: { reconciled: true, handedOff: hopIndex } }
        : null;
    case "supply-chain.settle":
      return hop && statusRank(hop.status) >= statusRank("paid")
        ? { status: "DONE", result: { reconciled: true, settled: hopIndex } }
        : null;
    case "supply-chain.verify":
      return hop && statusRank(hop.status) >= statusRank("verified")
        ? { status: "DONE", result: { reconciled: true, verified: hopIndex } }
        : null;
  }
}

/** Expected hop count is pinned by the process definition version
 *  (R2 H-3): the `1.0.0-h<N>` shape binds offer's hops[] — a "weaker"
 *  or mismatched offer is refused. Bare `1.0.0` binds only on the
 *  canonical supply-chain def (its own shape is fixed); ad-hoc
 *  definitions govern themselves. */
export function expectedHops(ctx: ExecutorContext): number | undefined {
  const v = ctx.instance?.version;
  const m = /^1\.0\.0-h(\d+)$/.exec(v ?? "");
  if (m) return Number(m[1]);
  if (v === "1.0.0" && ctx.instance?.workflowId === "supply-chain") return 1;
  return undefined;
}

/**
 * Caller's acting 0x identity: the CHECKED wallet (ctx.matchedWallet —
 * R2 H-1), else the actor's eip155 ref on the pinned chain. Using the
 * first wallet in actorRef would let a caller satisfy the ownership
 * check with wallet A and spend as wallet B.
 */
export function evmAddressOf(
  actor: ActorRef,
  ctx: ExecutorContext,
): `0x${string}` | undefined {
  if (ctx.matchedWallet) return ctx.matchedWallet.value as `0x${string}`;
  const chainId = (ctx.deps as { runtimeChainId?: number }).runtimeChainId;
  const r = walletRefsOf(actor, chainId)[0];
  return r ? (r.value as `0x${string}`) : undefined;
}

export const failOutcome = (
  reasonCode: string,
  message: string,
): ExecutionOutcome => ({
  status: "FAILED",
  reasonCode,
  message: message.slice(0, 400),
});

export const rejectOutcome = reject;
