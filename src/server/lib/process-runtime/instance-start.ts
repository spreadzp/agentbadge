/**
 * SLICE-245-1/245-4 (EPIC-245): startProcess — split from instance.ts
 * for the max-lines limit (same module). Creates a ProcessInstance:
 * validates the definition exists, then journals the deterministic
 * init row (commandId init:<pid> — UNIQUE, so a repeated start
 * replays, never double-creates).
 */
import { PROCESS_INSTANCE_ID_RE } from "./commands";
import {
  newProcessInstanceId,
  type ProcessInstance,
  type ProcessRuntimeDeps,
} from "./instance";
import {
  ActorRefSchema,
  type ActorRef,
} from "./types";
import { canonicalJson, definitionHash } from "./workflows/registry";
import {
  getProcess,
  initCommandId,
  PROCESS_INIT_KIND,
  PROCESS_INIT_STEP_ID,
  reconstructInstance,
  type ProcessInitPayload,
} from "./instance-project";

export interface StartProcessArgs {
  workflowId: string;
  version: string;
  context?: Record<string, unknown>;
  /** REQUIRED (R3 H-5): the recorded starter is the cancel
   *  authority — an initiator-less instance can never be cancelled
   *  (wiring returns `none`, fail-closed). */
  initiator: ActorRef;
  /** The authenticated caller, when the entry point authenticates —
   *  forwarded to authorizeStart which requires caller ≡ initiator
   *  (R6 H-3). */
  caller?: ActorRef;
  /**
   * Caller-chosen id for idempotent start (e.g. shipment-bound —
   * see deriveProcessInstanceId). Default: generated `proc:<uuid>`.
   */
  processInstanceId?: string;
}

/**
 * One-instance-per-binding (R3 H-5): a domain can bind the pid to a
 * business id — `sc:<shipmentId>` makes a second start on the same
 * shipment a replay/REPLAY_MISMATCH, never a second instance. Ids
 * stay inside PROCESS_INSTANCE_ID_RE ([\w:.-]).
 */
export const SHIPMENT_PID_PREFIX = "sc:";
/** The pid derivation is case-normalized (R6 H-3): the sc: binding
 *  slot is one per business id — `sc:Order` and `sc:ORDER` are the
 *  same binding, so case-variant starts can't fork squat surfaces.
 *  The domain keeps the context's recorded casing. */
export const shipmentProcessInstanceId = (shipmentId: string): string =>
  `${SHIPMENT_PID_PREFIX}${shipmentId.toLowerCase()}`;
export type StartProcessResult =
  | { ok: true; instance: ProcessInstance; replayed: boolean }
  | {
      ok: false;
      rejection: { code: string; message: string };
    };

export async function startProcess(
  args: StartProcessArgs,
  deps: ProcessRuntimeDeps,
): Promise<StartProcessResult> {
  // version "auto" → wiring derives the definition version from the
  // start context (R2 H-3) — the caller can't pin a weaker shape.
  const version =
    args.version === "auto" && deps.resolveStartVersion
      ? deps.resolveStartVersion(args.workflowId, args.context)
      : args.version;
  if (version === undefined) {
    return {
      ok: false,
      rejection: {
        code: "VERSION_UNRESOLVED",
        message: `version "auto" for ${args.workflowId} did not resolve from context`,
      },
    };
  }
  const def = deps.resolveWorkflow(args.workflowId, version);
  if (!def) {
    return {
      ok: false,
      rejection: {
        code: "WORKFLOW_NOT_FOUND",
        message: `no definition ${args.workflowId}@${version}`,
      },
    };
  }
  // R4 audit M-10: the recorded initiator is a journal-trusted
  // ActorRef — schema-validate it like every boundary value, or a
  // malformed caller shape lands on the init row as cancel authority.
  const initiator = ActorRefSchema.safeParse(args.initiator);
  if (!initiator.success) {
    return {
      ok: false,
      rejection: {
        code: "INITIATOR_INVALID",
        message: "initiator is not a valid ActorRef",
      },
    };
  }
  // Bounded start context (R4 M-10): it lands inside the 64KB journal
  // payload — an unbounded blob could starve the init row or bloat
  // every history read. JSON.stringify THROWS on BigInt/cycles
  // (R6 M-9): refuse instead of crashing the route. Measured in BYTES
  // (R7 nit): `.length` counts UTF-16 code units — a multibyte
  // context under the char bound overflows the byte bound.
  let contextBytes: number;
  try {
    contextBytes = Buffer.byteLength(
      JSON.stringify(args.context ?? null),
      "utf8",
    );
  } catch {
    return {
      ok: false,
      rejection: {
        code: "CONTEXT_UNSERIALIZABLE",
        message:
          "start context is not JSON-serializable (BigInt or cyclic value)",
      },
    };
  }
  if (contextBytes > 8_192) {
    return {
      ok: false,
      rejection: {
        code: "CONTEXT_TOO_LARGE",
        message: `start context is ${contextBytes}B — exceeds 8192B bound`,
      },
    };
  }
  const pid =
    args.processInstanceId ?? deps.genInstanceId?.() ?? newProcessInstanceId();
  // The pid must parse as a command's processInstanceId (R5 M-7):
  // a caller-chosen id outside PROCESS_INSTANCE_ID_RE would journal
  // an init row whose every later command DENIES at parse — the
  // instance is unreachable forever (e.g. sc: + a 128-char
  // shipmentId overflows the 128-char pid bound).
  if (!PROCESS_INSTANCE_ID_RE.test(pid)) {
    return {
      ok: false,
      rejection: {
        code: "PID_INVALID",
        message: `processInstanceId does not match ${PROCESS_INSTANCE_ID_RE}`,
      },
    };
  }
  // The pid's ENCODED length must leave room in a sys: command id
  // (R6 M-9): `sys:<Kind>:<enc pid>:<enc step>:<occ>` is capped at
  // 250 chars and `:` encodes to %3A — a colon-heavy 128-char pid
  // overflows the bound and its steps can never be retried.
  if (encodeURIComponent(pid).length > 160) {
    return {
      ok: false,
      rejection: {
        code: "PID_INVALID",
        message:
          `processInstanceId encodes to ${encodeURIComponent(pid).length}` +
          ` chars — over the 160-char bound that keeps sys: command ids inside 250`,
      },
    };
  }
  const authz = deps.authorizeStart({
    initiator: initiator.data,
    ...(args.caller !== undefined ? { caller: args.caller } : {}),
    workflowId: args.workflowId,
    version,
    context: args.context,
    // The pid must be known at authorization time (R4 H-4): wiring
    // binds it to the business id in context (one-instance-per-binding).
    processInstanceId: pid,
  });
  if (!authz.ok) {
    return {
      ok: false,
      rejection: { code: authz.code, message: authz.message },
    };
  }
  const payload: ProcessInitPayload = {
    workflowId: args.workflowId,
    version,
    definitionHash: definitionHash(def),
    ...(args.context ? { context: args.context } : {}),
    initiator: initiator.data,
  };
  const ins = await deps.journal.insert({
    commandId: initCommandId(pid),
    processInstanceId: pid,
    stepId: PROCESS_INIT_STEP_ID,
    kind: PROCESS_INIT_KIND,
    status: "DONE",
    payload,
  });
  // A duplicate is a replay ONLY for an identical request (audit
  // M-5): a same-pid start with different workflow/context is a
  // conflict — the recorded init row wins and the caller is told.
  if (ins.duplicate) {
    const recorded = ins.entry.payload as ProcessInitPayload;
    const same =
      canonicalJson({ ...recorded, definitionHash: undefined }) ===
      canonicalJson({ ...payload, definitionHash: undefined });
    if (!same) {
      return {
        ok: false,
        rejection: {
          code: "REPLAY_MISMATCH",
          message: `instance ${pid} exists with different start parameters`,
        },
      };
    }
  }
  const view = await getProcess(pid, deps);
  return {
    ok: true,
    instance: view?.instance ?? reconstructInstance(pid, [], def, payload),
    replayed: ins.duplicate,
  };
}
