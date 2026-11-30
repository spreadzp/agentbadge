/**
 * EPIC-245 (R3 H-5): shared process-runtime wiring — the background
 * sweeper AND the ops retry route must build the same DispatchDeps
 * so the seams (expectedActor, authenticateActor, executorDeps)
 * stay consistent. When the seams were built ad-hoc per call site
 * every one of them stayed optional and none was wired.
 */
import { getConfig } from "../../config/env";
import { getDatabase } from "../lib/database";
import type { DispatchDeps } from "../lib/process-runtime/dispatch";
import {
  journalInstancePort,
  SHIPMENT_PID_PREFIX,
  shipmentProcessInstanceId,
  type ProcessRuntimeDeps,
} from "../lib/process-runtime/instance";
import {
  ensureSupplyChainWorkflow,
  getDefinition,
} from "../lib/process-runtime/workflows";
import { resolveExecutor } from "../lib/process-runtime/executors";
import type { JournalPort } from "../lib/process-runtime/ports";
import { matchActor, walletRefsOf } from "../lib/process-runtime/checks-actors";
import { roleBoundExpectedActor } from "./sc-actors";
import type { ActorRef } from "../lib/process-runtime/types";

// Actor map lives in sc-actors.ts (max-lines split) — re-exports keep
// the import surface unchanged (ops route imports the deprecated name).
export { roleBoundExpectedActor } from "./sc-actors";

/**
 * dispatch() is fail-closed until a real authenticated-caller
 * channel exists (R3 H-5): the seam is REQUIRED and returns
 * undefined — "absent seam → trust caller actorRef" was the forge
 * path. dispatchSystem/resumeCommand never invoke it.
 */
export const denyAllAuthenticateActor = (): ActorRef | undefined => undefined;

/**
 * supply-chain@1.0.0-h<N> resolves on demand — the per-hop factory
 * def registers itself deterministically. Version normalize (R3
 * nit): `h007` resolves to the `h7` def — version strings are exact
 * registry keys, so an unnormalized alias would mint a second def.
 * A hops value outside the bound throws RangeError — refuse instead
 * of crashing a read path.
 */
// Resolved defs are immutable registry values — memoize the
// id@version lookup (R4 audit M-9): ensureSupplyChainWorkflow
// re-derives a per-hop def on every call otherwise. Bounded: a
// flooded key space stops caching rather than growing unboundedly.
const RESOLVE_CACHE_MAX = 512;
const resolveCache = new Map<
  string,
  ReturnType<typeof getDefinition> | undefined
>();
export function resolveRuntimeWorkflow(
  workflowId: string,
  version: string,
) {
  const key = `${workflowId}@${version}`;
  const hit = resolveCache.get(key);
  if (hit !== undefined || resolveCache.has(key)) return hit;
  let def: ReturnType<typeof getDefinition> | undefined;
  if (workflowId === "supply-chain") {
    const m = /^1\.0\.0-h0*(\d+)$/.exec(version);
    if (m) {
      try {
        def = ensureSupplyChainWorkflow(Number(m[1]));
      } catch {
        def = undefined;
      }
    }
  } else {
    def = getDefinition(workflowId, version);
  }
  // Hits only (R5 nit): a cached `undefined` is a negative cache —
  // a def registered AFTER a miss would stay unresolvable forever.
  if (def !== undefined && resolveCache.size < RESOLVE_CACHE_MAX) {
    resolveCache.set(key, def);
  }
  return def;
}

/**
 * The complete dispatch deps for this deployment. Callers add the
 * per-site fields (leaseOwner, intervalMs, enabled).
 */
export function buildRuntimeDispatchDeps(): DispatchDeps {
  const processRuntime = getConfig().processRuntime;
  const journal = getDatabase().processJournal as JournalPort;
  return {
    journal,
    instances: journalInstancePort(journal, resolveRuntimeWorkflow),
    resolveWorkflow: resolveRuntimeWorkflow,
    // system.* resolve to built-ins; domain adapters register
    // alongside — unresolved stepTypes deny fail-closed.
    resolveExecutor,
    executorTimeoutMs: processRuntime?.executorTimeoutMs,
    // Wallet identity pins to the deployment chain — an eip155 ref
    // on a foreign chain is a different actor (R2 H-1).
    runtimeChainId: processRuntime?.chainId,
    // Role-bound ownership (R5 H-6): supply-chain steps pin their
    // role-holder wallet from the ledger-derived plan — the kernel
    // is no longer a pass-through to the domain's guards.
    expectedActor: roleBoundExpectedActor({
      ledger: getDatabase().econLedger,
      chainId: processRuntime?.chainId,
    }),
    authenticateActor: denyAllAuthenticateActor,
    // Executors see ONLY this record (R3 M-9): ShipmentDeps rides
    // here — the ambient deps (journal, auth seams) never leak into
    // a domain adapter's surface.
    executorDeps: {
      shipment: { ledger: getDatabase().econLedger },
    },
  };
}

/**
 * The start-path deps (R4 H-4): authorizeStart enforces the
 * one-instance-per-binding invariant — supply-chain pids MUST be
 * `sc:<context.shipmentId>` so a second start on the same shipment
 * replays instead of forking a parallel instance. resolveStartVersion
 * binds the shipped shape from context (supply-chain hop count).
 */
export function buildProcessRuntimeDeps(): ProcessRuntimeDeps {
  const journal = getDatabase().processJournal as JournalPort;
  return {
    journal,
    resolveWorkflow: resolveRuntimeWorkflow,
    resolveStartVersion: (workflowId, context) => {
      if (workflowId === "supply-chain") {
        const n =
          typeof context?.hopCount === "number"
            ? context.hopCount
            : Array.isArray(context?.hops)
              ? context.hops.length
              : undefined;
        return typeof n === "number" && n >= 1 && n <= 51
          ? `1.0.0-h${n}`
          : undefined;
      }
      return getDefinition(workflowId, "1.0.0") ? "1.0.0" : undefined;
    },
    authorizeStart: (a) => {
      // An authenticated caller may only start AS itself (R6 H-3):
      // caller ≡ initiator under the deployment chain — a route can't
      // register a victim's wallet as the recorded cancel authority.
      if (a.caller !== undefined && a.initiator) {
        const chainId = getConfig().processRuntime?.chainId;
        if (!matchActor(a.initiator, a.caller, chainId).ok) {
          return {
            ok: false as const,
            code: "CALLER_INITIATOR_MISMATCH",
            message:
              "the authenticated caller must equal the recorded initiator",
          };
        }
      }
      // The sc: pid namespace is reserved for supply-chain bindings
      // (R5 M-7): a non-supply-chain start claiming `sc:*` would
      // squat a shipment's binding slot.
      if (
        a.workflowId !== "supply-chain" &&
        a.processInstanceId.startsWith(SHIPMENT_PID_PREFIX)
      ) {
        return {
          ok: false as const,
          code: "PID_NAMESPACE_RESERVED",
          message:
            `pid namespace "${SHIPMENT_PID_PREFIX}" is reserved for ` +
            `supply-chain instances (got ${a.processInstanceId} on ` +
            `${a.workflowId})`,
        };
      }
      // The initiator must carry a deployment-chain wallet — a
      // wallet-less starter can never act on its own money steps and
      // records a cancel authority nobody can exercise (R5 H-6:
      // authorizeStart authenticates the initiator now — previously
      // any caller could record a wallet-less or foreign-chain
      // starter as the process's cancel authority).
      if (a.workflowId === "supply-chain") {
        const shipmentId = a.context?.shipmentId;
        const want =
          typeof shipmentId === "string" && shipmentId.length > 0
            ? shipmentProcessInstanceId(shipmentId)
            : undefined;
        if (want === undefined || a.processInstanceId !== want) {
          return {
            ok: false as const,
            code: "PID_BINDING_MISMATCH",
            message:
              `supply-chain instances bind pid to context.shipmentId ` +
              `(expected ${want ?? "sc:<shipmentId>"}, got ${a.processInstanceId})`,
          };
        }
        const chainId = getConfig().processRuntime?.chainId;
        if (
          !a.initiator ||
          walletRefsOf(a.initiator, chainId).length === 0
        ) {
          return {
            ok: false as const,
            code: "INITIATOR_WALLET_REQUIRED",
            message:
              "supply-chain starts require an initiator carrying a " +
              "deployment-chain wallet — the initiator is the process's " +
              "cancel authority and its first client",
          };
        }
      }
      return { ok: true as const };
    },
  };
}
