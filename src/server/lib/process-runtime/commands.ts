/**
 * SLICE-245-1 (EPIC-245, D-245-Q2/Q8, ADR-02): ExecutionCommand —
 * the single entry shape of the runtime. Every execution attempt,
 * sync or sweeper-driven, is expressed as a command and logged
 * identically in the journal (245-2/3).
 *
 * kind is a CLOSED enum — an unknown kind is a bounded rejection,
 * never a passthrough (AC). The set is partitioned:
 *   - domain kinds  — issued by callers (commandId = caller uuid)
 *   - system kinds  — issued by the runtime itself; commandId is the
 *     deterministic `sys:{kind}:{instance}:{step}:{occurrence}` form
 *     (D-245-Q8) built by systemCommandId() — retries never duplicate
 *     execution.
 *
 * commandId is the financial-safety anchor: UNIQUE in the journal,
 * a repeat dispatch returns the recorded result, never re-executes.
 */
import { z } from "zod";
import { ActorRefSchema, STEP_ID_RE } from "./types";

// ---------- command kinds (closed set) ----------

export const DOMAIN_COMMAND_KINDS = [
  "CompleteStep",
  "AcceptHandoff",
  "SubmitEvidence",
  "CancelProcess",
] as const;
export type DomainCommandKind = (typeof DOMAIN_COMMAND_KINDS)[number];

export const SYSTEM_COMMAND_KINDS = [
  "RetryStep",
  "WakeStep",
  "TimeoutStep",
] as const;
export type SystemCommandKind = (typeof SYSTEM_COMMAND_KINDS)[number];

export const EXECUTION_COMMAND_KINDS = [
  ...DOMAIN_COMMAND_KINDS,
  ...SYSTEM_COMMAND_KINDS,
] as const;
export type ExecutionCommandKind =
  (typeof EXECUTION_COMMAND_KINDS)[number];

// ---------- commandId ----------

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** Deterministic system id — `sys:` prefix plus safe tokens. */
const SYS_COMMAND_ID_RE = /^sys:[\w:.-]{1,250}$/;
const PROCESS_INSTANCE_ID_RE = /^[\w:.-]{1,128}$/;

/** D-245-Q8 canonical form for runtime-issued commands. */
export const systemCommandId = (
  kind: SystemCommandKind,
  processInstanceId: string,
  stepId: string,
  occurrence: string | number,
): string => `sys:${kind}:${processInstanceId}:${stepId}:${occurrence}`;

// ---------- schema ----------

/**
 * ExecutionCommand {commandId, processInstanceId, stepId, kind,
 * payload, actorRef, issuedAt} — strict: extra fields rejected.
 * payload is domain data, opaque to the kernel; executors validate
 * it at their own boundary (245-7).
 */
export const ExecutionCommandSchema = z
  .object({
    commandId: z
      .string()
      .max(256)
      .refine((v) => UUID_RE.test(v) || SYS_COMMAND_ID_RE.test(v), {
        message: "commandId must be a uuid or a deterministic sys: id",
      }),
    processInstanceId: z.string().regex(PROCESS_INSTANCE_ID_RE),
    stepId: z.string().min(1).max(64).regex(STEP_ID_RE),
    kind: z.enum(EXECUTION_COMMAND_KINDS),
    payload: z.record(z.string(), z.unknown()).default({}),
    actorRef: ActorRefSchema,
    issuedAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type ExecutionCommand = z.infer<typeof ExecutionCommandSchema>;

// ---------- bounded parse ----------

/** Bound attacker-influenced echo text — strip control/format chars. */
const ECHO_BAD = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const bound = (s: string, n = 200): string =>
  s.replace(ECHO_BAD, "").slice(0, n);

export const COMMAND_REJECTION = {
  INVALID_SCHEMA: "COMMAND_INVALID_SCHEMA",
  UNKNOWN_KIND: "COMMAND_UNKNOWN_KIND",
  SYS_ID_MISMATCH: "COMMAND_SYS_ID_MISMATCH",
} as const;
export type CommandRejectionCode =
  (typeof COMMAND_REJECTION)[keyof typeof COMMAND_REJECTION];

export interface CommandRejection {
  code: CommandRejectionCode;
  message: string;
}
export type CommandParseResult =
  | { ok: true; command: ExecutionCommand }
  | { ok: false; rejection: CommandRejection };

const reject = (
  code: CommandRejectionCode,
  message: string,
): CommandParseResult => ({ ok: false, rejection: { code, message } });

export const isSystemKind = (kind: string): kind is SystemCommandKind =>
  (SYSTEM_COMMAND_KINDS as readonly string[]).includes(kind);

/**
 * Boundary validation (D-245-Q2): unknown kind is distinguished from
 * generic schema failure so callers get a precise reasonCode. System
 * kinds must carry their deterministic sys: commandId — a system
 * command with a caller-uuid id is a construction bug, fail closed.
 */
export const parseExecutionCommand = (
  raw: unknown,
): CommandParseResult => {
  if (typeof raw !== "object" || raw === null) {
    return reject(COMMAND_REJECTION.INVALID_SCHEMA, "command must be an object");
  }
  const kind = (raw as { kind?: unknown }).kind;
  if (
    typeof kind !== "string" ||
    !(EXECUTION_COMMAND_KINDS as readonly string[]).includes(kind)
  ) {
    return reject(
      COMMAND_REJECTION.UNKNOWN_KIND,
      `unknown command kind "${bound(String(kind), 64)}"`,
    );
  }
  const parsed = ExecutionCommandSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return reject(COMMAND_REJECTION.INVALID_SCHEMA, bound(msg));
  }
  if (isSystemKind(kind) && !SYS_COMMAND_ID_RE.test(parsed.data.commandId)) {
    return reject(
      COMMAND_REJECTION.SYS_ID_MISMATCH,
      `system kind "${kind}" requires a deterministic sys: commandId`,
    );
  }
  return { ok: true, command: parsed.data };
};
