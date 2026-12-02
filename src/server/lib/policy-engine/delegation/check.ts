/** SLICE-246-3: DelegationCheckProvider seam for pre-policy delegation checks. */
import type { DelegationPort } from "../ports";
import type { ActorRef, DelegationScope, ExecutionCommand, PolicyDecision, PolicyReason, ResolvedDelegation } from "../types";
import { resolveDelegation } from "./resolve";
import { sameActor, type DelegationStore } from "./types";

export interface DelegationCheckProviderOptions {
  domain?: string;
  maxDepth?: number;
  now?: () => string;
}

const reason = (code: string, message: string): PolicyReason => ({
  code,
  message,
  policyId: "delegation-check",
  policyVersion: "1.0.0",
});

const decision = (kind: "ALLOW" | "DENY", r: PolicyReason): PolicyDecision =>
  kind === "ALLOW" ? { kind, reasons: [r], obligations: [] } : { kind, reasons: [r] };

/** Combines the DelegationPort read seam with a fail-closed command check. */
export class DelegationCheckProvider implements DelegationPort {
  constructor(
    private readonly store: DelegationStore,
    private readonly options: DelegationCheckProviderOptions = {},
  ) {}

  resolve(actor: ActorRef, scope: DelegationScope): Promise<ResolvedDelegation[]> {
    const now = this.options.now?.() ?? new Date().toISOString();
    return resolveDelegation(actor, scope, this.store, {
      maxDepth: this.options.maxDepth,
      now,
    }).then((out) => ("granted" in out ? out.chain : []));
  }

  async check(
    cmd: ExecutionCommand,
    issuer: ActorRef,
    scope: DelegationScope = {
      processInstanceId: cmd.processInstanceId,
      domain: this.options.domain,
      action: cmd.kind,
      stepId: cmd.stepId,
    },
  ): Promise<PolicyDecision> {
    if (sameActor(cmd.actorRef, issuer)) {
      return decision("ALLOW", reason("delegation_not_required", "command actor is the issuer"));
    }
    const out = await resolveDelegation(cmd.actorRef, scope, this.store, {
      maxDepth: this.options.maxDepth,
      now: this.options.now?.() ?? new Date().toISOString(),
      rootDelegator: issuer,
    });
    if ("granted" in out) {
      return decision("ALLOW", reason("delegation_valid", `valid delegation chain of depth ${out.chain.length}`));
    }
    return decision("DENY", reason(out.reason.code, out.reason.message));
  }
}
