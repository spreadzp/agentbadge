/**
 * EPIC-245 (R5 H-6, R6 H-2/H-3/M-2/M-7/M-8): the role-bound
 * expectedActor map — split from process-runtime-deps.ts for the
 * max-lines limit (same module).
 */
import { shipmentState } from "../lib/econ-ledger/supply-chain/state";
import { SHIPMENT_PID_PREFIX } from "../lib/process-runtime/instance";
import type { ExpectedActorLookup } from "../lib/process-runtime/ports-checks";
import type { ActorRef } from "../lib/process-runtime/types";

/**
 * Actor model (R4 audit M-10, R5 audit H-6, R6 audit H-2/H-3): the
 * role-bound lookup reads the shipment's ledger-derived plan and pins
 * the step's owner:
 *
 *   offer   → the instance initiator (R6 H-3 — "first caller becomes
 *             the client" let a stranger squat a known sc:<id> pid;
 *             the initiator already carries the deployment wallet)
 *   accept  → that hop's plan receiver
 *   handoff → current custody-holder (hop 0: client; hop i>0: the
 *             previous hop's receiver)
 *   settle  → the client (the payer)
 *   verify  → the evaluator (next hop's receiver; last hop: client)
 *   system.* (inside an sc: pid) → the initiator (R6 H-2 — an `any`
 *             verdict let a walletless caller flood PENDING rows on
 *             gate steps until HISTORY_TRUNCATED froze the instance)
 *
 * The expected ActorRef carries the ROLE wallet under the deployment
 * chain namespace (R6 M-7 — building it from the caller's own refs
 * capped at 8 dropped a ninth+ eip155 ref). A state read that can't
 * resolve the role-holder is fail-closed `none`; an infra error
 * PROPAGATES (R6 M-2 — swallowing it as `none` recorded a sticky
 * STEP_LOCKED/CANCELLED on a transient ledger blip; thrown errors land
 * in the CHECK_ERROR backoff instead).
 *
 * CancelProcess stays initiator-bound — the recorded starter is the
 * cancel authority (the kernel's cancel leg re-verifies it too).
 */
const roleWalletActor = (
  caller: ActorRef,
  wallet: string,
  chainId?: number,
): ActorRef => ({
  type: caller.type,
  externalReferences: [
    {
      // The deployment-chain namespace is the only one matchActor
      // consults when chainId is pinned — an exact ref, no cap.
      namespace: `eip155:${chainId ?? "unpinned"}`,
      referenceType: "wallet",
      value: wallet,
    },
  ],
});

/** M-8: one plan read can serve every expectedActor call on the pid
 *  for TTL_MS — the pre-insert gate, the post-claim leg and a retry
 *  leg in the same second stop re-reading the ledger. Bounded 256
 *  entries; staleness is safe because the adapter re-reads live state
 *  (reconciled) before any domain call. */
const PLAN_CACHE_TTL_MS = 5_000;
const PLAN_CACHE_MAX = 256;

export function roleBoundExpectedActor(a: {
  ledger: Parameters<typeof shipmentState>[0];
  chainId?: number;
}): ExpectedActorLookup {
  type Plan = Awaited<ReturnType<typeof shipmentState>> | null;
  const planCache = new Map<string, { at: number; plan: Plan }>();
  const readPlan = async (shipmentId: string): Promise<Plan> => {
    const hit = planCache.get(shipmentId);
    if (hit && hit.at + PLAN_CACHE_TTL_MS > Date.now()) return hit.plan;
    // Infra errors THROW (R6 M-2) — the caller's CHECK_ERROR backoff
    // retries instead of recording a permanent denial. Empty plans
    // are NOT cached (R7 nit, corrected R8 Low-2): shipmentState
    // never returns null — a pre-offer read returns hops:[], which
    // would deny STEP_LOCKED for the TTL; on the sweeper path that
    // lands a terminal CANCELLED on a legitimately queued row.
    const plan = await shipmentState(a.ledger, shipmentId, {
      light: true,
    });
    if (plan.hops.length > 0 || plan.client !== undefined) {
      if (planCache.size >= PLAN_CACHE_MAX) planCache.clear();
      planCache.set(shipmentId, { at: Date.now(), plan });
    }
    return plan;
  };
  return async (command, ctx) => {
    // A legacy sc: instance with NO recorded initiator resolves
    // `none` everywhere — including cancel (R7 M-5): it wedges
    // fail-closed by design (initiator is required since R3, so only
    // pre-R3 rows hit this; recovery is an ops migration, not a
    // runtime path).
    if (command.kind === "CancelProcess") {
      return ctx.instance?.initiator
        ? { kind: "actor", actor: ctx.instance.initiator }
        : { kind: "none" };
    }
    const pid = ctx.instance?.id ?? command.processInstanceId;
    if (!pid.startsWith(SHIPMENT_PID_PREFIX)) {
      return {
        kind: "any",
        reason:
          "non-supply-chain domain step — the domain attributes the " +
          "effect to the checked actor (R4 audit M-10)",
      };
    }
    // Inside an sc: pid the initiator is the only privileged caller:
    // supply-chain.* steps resolve per-role below; EVERYTHING else
    // (system.gate, wake, future non-sc kinds) is initiator-bound so
    // a walletless or foreign caller can't land flood rows (R6 H-2).
    const stepType = ctx.step?.stepType ?? "";
    if (!stepType.startsWith("supply-chain.")) {
      return ctx.instance?.initiator
        ? { kind: "actor", actor: ctx.instance.initiator }
        : { kind: "none" };
    }
    if (stepType === "supply-chain.offer") {
      return ctx.instance?.initiator
        ? { kind: "actor", actor: ctx.instance.initiator }
        : { kind: "none" };
    }
    const shipmentId = ctx.instance?.context?.shipmentId;
    if (typeof shipmentId !== "string" || shipmentId.length === 0) {
      return { kind: "none" };
    }
    const state = await readPlan(shipmentId);
    if (!state || state.hops.length === 0) return { kind: "none" };
    // The step's OWN hop is authoritative (R6 M-7 — the caller's
    // payload.hopIndex let a participant name a hop whose role they
    // hold and pass the gate on a different step; hopScopeOk in the
    // adapter keys on step.config the same way).
    const hopIndex = ctx.step?.config?.hopIndex;
    const hop =
      typeof hopIndex === "number"
        ? state.hops.find((h) => h.hopIndex === hopIndex)
        : undefined;
    const role = ((): string | undefined => {
      switch (stepType) {
        case "supply-chain.accept":
          return hop?.receiver;
        case "supply-chain.handoff":
          return hopIndex === 0
            ? state.client
            : state.hops.find((h) => h.hopIndex === (hopIndex as number) - 1)
                ?.receiver;
        case "supply-chain.settle":
          return state.client;
        case "supply-chain.verify":
          return (
            state.hops.find((h) => h.hopIndex === (hopIndex as number) + 1)
              ?.receiver ?? state.client
          );
        default:
          return undefined;
      }
    })();
    if (!role) return { kind: "none" };
    return {
      kind: "actor",
      actor: roleWalletActor(command.actorRef, role, a.chainId),
    };
  };
}
