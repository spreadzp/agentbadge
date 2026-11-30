/**
 * EPIC-245 (R5 H-6): the role-bound expectedActor map — split from
 * process-runtime-deps.ts for the max-lines limit (same module).
 */
import { shipmentState } from "../lib/econ-ledger/supply-chain/state";
import {
  SHIPMENT_PID_PREFIX,
  type ProcessInstance,
} from "../lib/process-runtime/instance";
import type {
  ExpectedActorLookup,
  ExpectedActorResult,
} from "../lib/process-runtime/ports-checks";
import type { ActorRef } from "../lib/process-runtime/types";

/**
 * Actor model (R4 audit M-10, R5 audit H-6): binding the initiator
 * to EVERY step made counterparties unable to act, but an `any`
 * verdict for all domain commands left the domain as the SOLE
 * authority — the kernel added nothing. The role-bound lookup reads
 * the shipment's ledger-derived plan and pins the step's owner:
 *
 *   offer   → `any` wallet-bearer (first caller BECOMES the client —
 *             the domain binds it; there is no prior role to pin)
 *   accept  → that hop's plan receiver
 *   handoff → current custody-holder (hop 0: client; hop i>0: the
 *             previous hop's receiver)
 *   settle  → the client (the payer)
 *   verify  → the evaluator (next hop's receiver; last hop: client)
 *
 * The expected ActorRef carries the ROLE wallet under the caller's
 * own eip155 namespaces — a caller holding the role wallet under
 * any of its wallet refs matches; the caller's actor type rides
 * (the check is the wallet, not the type). A state read that can't
 * resolve the role-holder is fail-closed `none`.
 *
 * CancelProcess stays initiator-bound — the recorded starter is the
 * cancel authority (the kernel's cancel leg re-verifies it too).
 */
const roleWalletActor = (caller: ActorRef, wallet: string): ActorRef => {
  const nss = [
    ...new Set(
      caller.externalReferences
        .filter(
          (r) =>
            r.referenceType === "wallet" && /^eip155:\d+$/.test(r.namespace),
        )
        .map((r) => r.namespace),
    ),
  ].slice(0, 8);
  if (nss.length === 0) nss.push("eip155:1"); // unreachable-match shape
  return {
    type: caller.type,
    externalReferences: nss.map((namespace) => ({
      namespace,
      referenceType: "wallet",
      value: wallet,
    })),
  };
};

export function roleBoundExpectedActor(a: {
  ledger: Parameters<typeof shipmentState>[0];
}): ExpectedActorLookup {
  return async (command, ctx) => {
    if (command.kind === "CancelProcess") {
      return ctx.instance?.initiator
        ? { kind: "actor", actor: ctx.instance.initiator }
        : { kind: "none" };
    }
    const pid = ctx.instance?.id ?? command.processInstanceId;
    const stepType = ctx.step?.stepType ?? "";
    if (!pid.startsWith(SHIPMENT_PID_PREFIX) || !stepType.startsWith("supply-chain.")) {
      return {
        kind: "any",
        reason:
          "non-supply-chain domain step — the domain attributes the " +
          "effect to the checked actor (R4 audit M-10)",
      };
    }
    const shipmentId = ctx.instance?.context?.shipmentId;
    if (typeof shipmentId !== "string" || shipmentId.length === 0) {
      return { kind: "none" };
    }
    if (stepType === "supply-chain.offer") {
      return {
        kind: "any",
        reason:
          "offer binds the client as first caller — no prior role " +
          "holder exists to pin (R5 H-6)",
      };
    }
    const state = await shipmentState(a.ledger, shipmentId, {
      light: true,
    }).catch(() => null);
    if (!state || state.hops.length === 0) return { kind: "none" };
    const hopIndex = (command.payload as { hopIndex?: unknown })?.hopIndex;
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
    return { kind: "actor", actor: roleWalletActor(command.actorRef, role) };
  };
}

/**
 * @deprecated R4 name — kept for callers; the role-bound factory is
 * the wired implementation (R5 H-6).
 */
export const initiatorBoundExpectedActor: ExpectedActorLookup = (
  command,
  ctx: { instance?: ProcessInstance },
) => {
  if (command.kind === "CancelProcess") {
    return ctx.instance?.initiator
      ? { kind: "actor", actor: ctx.instance.initiator }
      : { kind: "none" };
  }
  return {
    kind: "any",
    reason:
      "domain steps are open to any wallet-bearing actor — the domain " +
      "attributes the effect to the checked actor (R4 audit M-10)",
  } satisfies ExpectedActorResult;
};
