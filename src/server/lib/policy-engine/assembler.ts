/**
 * SLICE-246-2 (D-246-Q10): eval-context assembler. All IO/preload lives here;
 * policies receive only the resulting immutable-by-convention snapshot.
 */
import type { ConsentPort, DelegationPort, EscrowStatePort, SpendCheckPort } from "./ports";
import {
  EscrowStateSchema,
  ExecutionCommandSchema,
  PolicyEvalCtxSchema,
  PolicyStepStateSchema,
  type EscrowState,
  type ExecutionCommand,
  type PolicyEvalCtx,
  type PolicyRef,
  type PolicyStepState,
} from "./types";

export interface EvalContextDeps {
  delegation?: DelegationPort;
  spendCheck?: SpendCheckPort;
  consent?: ConsentPort;
  escrow?: EscrowStatePort;
}

export interface BuildEvalCtxOptions {
  /** Step-authored refs are input data, not a provider/dependency. */
  policyRefs?: readonly PolicyRef[];
}

const consentStub = () => ({
  kind: "ALLOW" as const,
  reasonCode: "consent_stub",
  message: "consent placeholder until EPIC-249",
});

function escrowFromStepState(stepState: PolicyStepState | null): EscrowState | null {
  const raw = stepState?.facts?.escrow;
  if (raw === undefined || raw === null) return null;
  const parsed = EscrowStateSchema.safeParse(raw);
  if (!parsed.success || Array.isArray(raw) || typeof raw !== "object") {
    throw new Error("invalid escrow snapshot in stepState.facts.escrow");
  }
  return parsed.data;
}

/**
 * Build the complete pure-policy input. Missing optional providers use the
 * 246-2 placeholders; declared-provider enforcement is the engine's job.
 * The optional fourth argument keeps the slice's 3-argument preload shape
 * while making policyRefs an explicit typed input (approved contract option A).
 */
export async function buildEvalCtx(
  cmd: ExecutionCommand,
  stepState: PolicyStepState | null,
  deps: EvalContextDeps = {},
  options: BuildEvalCtxOptions = {},
): Promise<PolicyEvalCtx> {
  const validCmd = ExecutionCommandSchema.parse(cmd);
  const validStepState = PolicyStepStateSchema.nullable().parse(stepState);
  const scope = {
    processInstanceId: validCmd.processInstanceId,
    action: validCmd.kind,
    stepId: validCmd.stepId,
  };
  const [resolvedDelegations, spendCheck, consentResult, escrowState] = await Promise.all([
    deps.delegation ? deps.delegation.resolve(validCmd.actorRef, scope) : [],
    deps.spendCheck ? deps.spendCheck.check(validCmd, validCmd.actorRef) : null,
    deps.consent ? deps.consent.check(validCmd.actorRef, validCmd) : consentStub(),
    deps.escrow ? deps.escrow.read(validCmd, validStepState) : escrowFromStepState(validStepState),
  ]);

  return PolicyEvalCtxSchema.parse({
    actor: validCmd.actorRef,
    command: validCmd,
    stepId: validCmd.stepId,
    stepState: validStepState,
    resolvedDelegations,
    spendCheck,
    consentResult,
    escrowState,
    ...(options.policyRefs ? { policyRefs: [...options.policyRefs] } : {}),
  });
}
