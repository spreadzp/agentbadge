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
const SYS_COMMAND_ID_RE = /^sys:[\w:.%\-]{1,250}$/;
const PROCESS_INSTANCE_ID_RE = /^[\w:.-]{1,128}$/;
export { PROCESS_INSTANCE_ID_RE };

/** Reserved namespaces — never accepted from the public entry (245-9
 *  audit H-4): `sys:` is runtime-issued, `init:` is startProcess's. */
const RESERVED_ID_RE = /^(sys|init):/;

/**
 * D-245-Q8 canonical form for runtime-issued commands. Segments are
 * percent-encoded so `:` inside a pid (`proc:<uuid>`) can't make the
 * id ambiguous to decode (245-9 nit) — `sys:Kind:pidEnc:stepEnc:occ`.
 */
export const systemCommandId = (
  kind: SystemCommandKind,
  processInstanceId: string,
  stepId: string,
  occurrence: string | number,
): string =>
  `sys:${kind}:${enc(processInstanceId)}:${enc(stepId)}:${enc(String(occurrence))}`;

const enc = (s: string): string => encodeURIComponent(s);

/** Mint-time bound (R7 M-5): a pid/step encoding past the sys: id
 *  window must be refused BEFORE journal — an oversized id can
 *  never parse, so the step would be unretryable silently. */
export const systemCommandIdFits = (id: string): boolean =>
  SYS_COMMAND_ID_RE.test(id);

/** Decode a sys: id into its fields — null when malformed. */
export const parseSysCommandId = (
  id: string,
): { kind: string; processInstanceId: string; stepId: string; occurrence: string } | null => {
  if (!id.startsWith("sys:")) return null;
  const parts = id.slice(4).split(":");
  if (parts.length !== 4) return null;
  try {
    const [kind, pid, stepId, occurrence] = parts.map((p) =>
      decodeURIComponent(p),
    );
    if (!kind || !pid || !stepId || !occurrence) return null;
    return { kind, processInstanceId: pid, stepId, occurrence };
  } catch {
    return null;
  }
};

/** Lifecycle marker: CancelProcess targets the instance, not a step. */
export const PROCESS_CANCEL_STEP_ID = "$cancel";

export const isReservedCommandId = (id: string): boolean =>
  RESERVED_ID_RE.test(id);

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
    stepId: z.string().min(1).max(64),
    kind: z.enum(EXECUTION_COMMAND_KINDS),
    payload: z.record(z.string(), z.unknown()).default({}),
    actorRef: ActorRefSchema,
    issuedAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .superRefine((v, ctx) => {
    // stepId shape: only CancelProcess may address the lifecycle
    // marker; every other command targets a real workflow stepId.
    if (v.kind === "CancelProcess") {
      if (v.stepId !== PROCESS_CANCEL_STEP_ID) {
        ctx.addIssue({
          code: "custom",
          path: ["stepId"],
          message: `CancelProcess targets ${PROCESS_CANCEL_STEP_ID}`,
        });
      }
    } else if (!STEP_ID_RE.test(v.stepId)) {
      ctx.addIssue({
        code: "custom",
        path: ["stepId"],
        message: "stepId must be kebab-case (workflow step identifier)",
      });
    }
    // Domain commands never ride a reserved id — a sys:-shaped id on
    // a caller kind is squatting on the runtime's namespace (245-9
    // audit H-4).
    if (!isSystemKind(v.kind) && isReservedCommandId(v.commandId)) {
      ctx.addIssue({
        code: "custom",
        path: ["commandId"],
        message: "domain commands cannot use a reserved sys:/init: id",
      });
    }
  });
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
  if (isSystemKind(kind)) {
    // A system commandId is not just sys:-shaped — it must BE the
    // deterministic id of (kind, instance, step): a self-declared
    // sys: id pointing elsewhere is a forgery (245-9 audit C-1/H-4).
    const sys = parseSysCommandId(parsed.data.commandId);
    if (
      !sys ||
      sys.kind !== kind ||
      sys.processInstanceId !== parsed.data.processInstanceId ||
      sys.stepId !== parsed.data.stepId
    ) {
      return reject(
        COMMAND_REJECTION.SYS_ID_MISMATCH,
        `system kind "${kind}" requires the deterministic sys: commandId`,
      );
    }
  }
  return { ok: true, command: parsed.data };
};
