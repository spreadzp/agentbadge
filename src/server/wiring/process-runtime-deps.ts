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
  type ProcessInstance,
} from "../lib/process-runtime/instance";
import {
  ensureSupplyChainWorkflow,
  getDefinition,
} from "../lib/process-runtime/workflows";
import { resolveExecutor } from "../lib/process-runtime/executors";
import type { JournalPort } from "../lib/process-runtime/ports";
import type { ExpectedActorLookup } from "../lib/process-runtime/ports-checks";
import type { ActorRef } from "../lib/process-runtime/types";

/**
 * The expected actor for any step is the instance initiator — the
 * recorded starter is the only authorized wallet set (v1
 * single-actor posture; per-step role binding lands with the 244
 * gate model). No initiator → "none" (fail-closed, nobody may act).
 */
export const initiatorBoundExpectedActor: ExpectedActorLookup = (
  _command,
  ctx: { instance?: ProcessInstance },
) =>
  ctx.instance?.initiator
    ? { kind: "actor", actor: ctx.instance.initiator }
    : { kind: "none" };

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
export function resolveRuntimeWorkflow(
  workflowId: string,
  version: string,
) {
  if (workflowId === "supply-chain") {
    const m = /^1\.0\.0-h0*(\d+)$/.exec(version);
    if (m) {
      try {
        return ensureSupplyChainWorkflow(Number(m[1]));
      } catch {
        return undefined;
      }
    }
  }
  return getDefinition(workflowId, version);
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
    expectedActor: initiatorBoundExpectedActor,
    authenticateActor: denyAllAuthenticateActor,
    // Executors see ONLY this record (R3 M-9): ShipmentDeps rides
    // here — the ambient deps (journal, auth seams) never leak into
    // a domain adapter's surface.
    executorDeps: {
      shipment: { ledger: getDatabase().econLedger },
    },
  };
}
