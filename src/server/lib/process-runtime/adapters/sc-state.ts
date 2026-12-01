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
import { z } from "zod";
import type { HopStatus } from "../../econ-ledger/supply-chain/types";
import { shipmentState } from "../../econ-ledger/supply-chain/state";
import type { ShipmentDeps } from "../../econ-ledger/supply-chain/types";
import type { ActorRef } from "../types";
import type { ExecutionOutcome, ExecutorContext } from "../ports";
import { reject } from "./sc-reconcile";

// Reconciliation moved to sc-reconcile.ts for the max-lines limit
// (same module family — re-export keeps the adapter surface).
export { reconciled, SC_EFFECT_FOREIGN } from "./sc-reconcile";

export const SC_HOP_SCOPE = "SC_HOP_SCOPE";
export const SC_HOP_UNPINNED = "SC_HOP_UNPINNED";
export const SC_PLAN_UNRESOLVED = "SC_PLAN_UNRESOLVED";
export const SC_SHIPMENT_UNBOUND = "SC_SHIPMENT_UNBOUND";
export const SC_SHIPMENT_MISMATCH = "SC_SHIPMENT_MISMATCH";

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
  /** Canonical events {kind,seq,actor} — reconciliation attribution
   *  (R3 M-4): a DONE claim must verify OUR actor wrote the mark,
   *  not just that the mark exists. */
  events: { kind: string; seq: number; actor: string }[];
}

/**
 * Ledger-derived shipment state — null when no events exist yet.
 * A ledger read ERROR propagates (R3 H-2): callers map it to a
 * DEFERRED retry — silently reading an error as "empty" would let
 * a reconcile-miss re-call the domain and double-commit an effect.
 */
export async function stateOf(
  deps: ShipmentDeps,
  shipmentId: string,
): Promise<State | null> {
  const s = await shipmentState(deps.ledger, shipmentId, { light: true });
  return s.hops.length === 0 && s.client === undefined
    ? null
    : {
        hops: s.hops as PlanHop[],
        client: s.client,
        events: s.events.map((e) => ({
          kind: e.kind,
          seq: e.seq,
          actor: e.actor,
        })),
      };
}

/** shipmentId binds to the instance start context (R2 H-3): a
 *  payload id that differs is a scope violation, and a process
 *  WITHOUT the binding cannot run supply-chain steps at all —
 *  falling back to the caller's payload id (R4 audit H-4) let an
 *  unbound process drive steps on an arbitrary shipmentId, and left
 *  authorizeStart unable to enforce one-instance-per-shipment. */
export function boundShipmentId(
  ctx: ExecutorContext,
  payloadId: string | undefined,
): { id: string } | { denied: ExecutionOutcome } {
  const bound = ctx.instance?.context?.shipmentId;
  if (typeof bound !== "string" || bound.length === 0) {
    return {
      denied: reject(
        SC_SHIPMENT_UNBOUND,
        "no shipmentId in instance context — a supply-chain process must bind one at start",
      ),
    };
  }
  // Exact compare (R8 Low-6): authorizeStart admits only canonical
  // lowercase ids (R8 M-3), so the recorded bound is already
  // canonical — a differently-cased payload is a real mismatch, and
  // Unicode folding must not equate ids (Kelvin sign folds to "k").
  if (payloadId !== undefined && payloadId !== bound) {
    return {
      denied: reject(
        SC_SHIPMENT_MISMATCH,
        "payload shipmentId ≠ instance context shipmentId",
      ),
    };
  }
  return { id: bound };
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
 * Caller's acting 0x identity — the CHECKED wallet ONLY (R3 H-4):
 * ctx.matchedWallet is what the ownership leg verified; falling back
 * to actorRef refs let a caller satisfy the check with wallet A and
 * spend as wallet B. No match → undefined → SC_ACTOR_UNRESOLVED.
 */
export function evmAddressOf(
  actor: ActorRef,
  ctx: ExecutorContext,
): `0x${string}` | undefined {
  return ctx.matchedWallet
    ? (ctx.matchedWallet.value as `0x${string}`)
    : undefined;
}

export const failOutcome = (
  reasonCode: string,
  message: string,
  opts?: { needsReconcile?: boolean },
): ExecutionOutcome => ({
  status: "FAILED",
  reasonCode,
  message: message.slice(0, 400),
  ...(opts?.needsReconcile ? { needsReconcile: true } : {}),
});

export const rejectOutcome = reject;

/* ── outcome helpers (moved from supply-chain.ts — same family) ── */

export const SC_INVALID_PAYLOAD = "SC_INVALID_PAYLOAD";

export const invalid = (
  stepType: string,
  issues: z.ZodError,
): ExecutionOutcome =>
  rejectOutcome(
    SC_INVALID_PAYLOAD,
    `${stepType} payload: ${issues.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ")}`,
  );

const LEDGER_RETRY_MS = 30_000;

export const deferredRead = (now: () => number): ExecutionOutcome => ({
  status: "DEFERRED",
  // Ledger read failed mid-execution (R3 H-2): retry is safe —
  // reconcile-first runs before any domain call.
  scheduledAt: new Date(now() + LEDGER_RETRY_MS).toISOString(),
  note: "ledger state read failed — scheduled reconcile retry",
});

export const aborted = (): ExecutionOutcome => ({
  status: "FAILED",
  reasonCode: "SC_ABORTED",
  message: "aborted before domain call",
});

/** Ledger state read → state or a DEFERRED outcome (R3 H-2: a read
 *  error must never be mistaken for "empty" — that would skip
 *  reconcile and re-call the domain, possibly double-committing). */
export async function readState(
  deps: ShipmentDeps,
  shipmentId: string,
  now: () => number,
): Promise<{ state: State | null } | { deferred: ExecutionOutcome }> {
  try {
    return { state: await stateOf(deps, shipmentId) };
  } catch {
    return { deferred: deferredRead(now) };
  }
}
