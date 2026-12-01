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
import { walletRefsOf } from "../lib/process-runtime/checks-actors";
import { roleBoundExpectedActor } from "./sc-actors";
import { wireScExecutor } from "./sc-executor-wire";
import type { ActorRef } from "../lib/process-runtime/types";

// Actor map lives in sc-actors.ts (max-lines split) — re-export keeps
// the import surface unchanged.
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
    // a domain adapter's surface. `executor` is deliberately UNWIRED
    // until the 245-9 audit gate lifts — supply-chain.settle refuses
    // SC_EXECUTOR_UNCONFIGURED (fail-closed, no live funds).
    executorDeps: {
      shipment: {
        ledger: getDatabase().econLedger,
        // 245-10: undefined unless PROCESS_SC_EXECUTOR_ENABLED — the
        // adapter keeps refusing SC_EXECUTOR_UNCONFIGURED otherwise.
        executor: wireScExecutor(),
      },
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
      // caller ≡ initiator — a route can't register a victim's wallet
      // as the recorded cancel authority. R7 M-1/R8 Low-5: EVERY
      // initiator externalReference (all namespaces, not only
      // deployment-chain wallets) must be in the caller's set — one
      // shared wallet let a caller smuggle `initiator = [A, victimB]`
      // or a victim's foreign-chain/non-wallet ref; the actor type
      // must match too (a different-typed initiator self-wedges every
      // later matchActor).
      if (a.caller !== undefined && a.initiator) {
        const norm = (r: { namespace: string; value: string }) =>
          `${r.namespace}#${r.value.toLowerCase()}`;
        const callerHas = new Set(
          (a.caller.externalReferences ?? []).map(norm),
        );
        const ok =
          a.initiator.type === a.caller.type &&
          (a.initiator.externalReferences ?? []).every((r) =>
            callerHas.has(norm(r)),
          );
        if (!ok) {
          return {
            ok: false as const,
            code: "CALLER_INITIATOR_MISMATCH",
            message:
              "the caller's type and full reference set must contain every initiator reference",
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
        // The money path needs an authenticated caller (R7 M-1):
        // omitting `caller` must not silently skip the initiator
        // check — internal jobs pass caller=initiator explicitly.
        if (a.caller === undefined) {
          return {
            ok: false as const,
            code: "CALLER_REQUIRED",
            message:
              "supply-chain starts require the authenticated caller (internal callers pass caller=initiator)",
          };
        }
        const shipmentId = a.context?.shipmentId;
        // Canonical lowercase ASCII binding id (R7 M-1 → R8 M-3):
        // the pid derives lowercased while context stores verbatim —
        // an uppercase id would bind sc:<lowercased> while operating
        // on a DIFFERENT case-sensitive ledger shipment, and squat
        // the victim's slot without knowing its exact casing.
        // Requiring the canonical form makes casing unambiguous.
        if (
          typeof shipmentId !== "string" ||
          !/^[a-z0-9._:-]{1,128}$/.test(shipmentId)
        ) {
          return {
            ok: false as const,
            code: "SHIPMENT_ID_INVALID",
            message:
              "context.shipmentId must be lowercase ASCII ^[a-z0-9._:-]{1,128}$",
          };
        }
        // Binding reserves the slot for the FIRST caller (R7 M-1
        // residual): a caller can still start sc:<a shipment id it
        // merely knows> before its owner — the durable control is
        // server-minted shipment ids, a domain decision deferred to
        // the shipment flow (the victim's later start replays-
        // mismatches, never silently co-opts).
        const want = shipmentProcessInstanceId(shipmentId);
        if (a.processInstanceId !== want) {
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
