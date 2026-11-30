/**
 * SLICE-245-9 (EPIC-245): actor identity helpers — split from
 * checks.ts for the max-lines limit (same module; checks.ts
 * re-exports sameActor so the import surface is unchanged).
 *
 * R2 audit H-1: matchActor returns WHICH wallet matched — the
 * executor must act as the CHECKED wallet, not the first wallet ref
 * in the caller's refs; the eip155 namespace is pinned to the
 * deployment chain so a same-address wallet on another chain is not
 * the same identity.
 */
import type { ExecutionCommand } from "./commands";
import { isSystemKind, parseExecutionCommand } from "./commands";
import type { ProcessInstance } from "./instance";
import type { ActorRef, ExternalReference, RuntimeProcessStep } from "./types";
import type { JournalEntryView } from "./ports";
import {
  CHECK_DENY,
  deny,
  type CheckContext,
  type CheckResult,
} from "./checks-legs";

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
/** Wallet refs ride as eip155:<chainId>/wallet — the walletRef()
 *  shape the auth layer and the agent-identity resolver produce. */
const EIP155_NS_RE = /^eip155:\d+$/;

export const isWalletRef = (r: ExternalReference): boolean =>
  r.referenceType === "wallet" && EIP155_NS_RE.test(r.namespace) && EVM_RE.test(r.value);

/** Wallet refs pinned to the deployment chain when chainId is given
 *  (R2 H-1): eip155:<other> is a different identity, not a match. */
export const walletRefsOf = (
  a: ActorRef,
  chainId?: number,
): ExternalReference[] =>
  a.externalReferences.filter(
    (r) =>
      isWalletRef(r) &&
      (chainId === undefined || r.namespace === `eip155:${chainId}`),
  );

const refKey = (r: ExternalReference): string =>
  `${r.namespace}#${r.referenceType}#${
    EVM_RE.test(r.value) ? r.value.toLowerCase() : r.value
  }`;

export interface ActorMatch {
  ok: boolean;
  /** The expected wallet the caller actually holds — pass-through
   *  to the executor so the checked identity is the spent identity. */
  matchedWallet?: { namespace: string; value: string };
}

/**
 * matchActor — the ownership verdict + the matched wallet.
 *   - actor.type must agree (R2 nit: an AI_AGENT ref must not
 *     satisfy a HUMAN expectation by sharing a reference)
 *   - when the EXPECTED actor carries wallets (on the pinned chain):
 *     the caller must hold at least one of them — that matched
 *     wallet is returned for executor use
 *   - otherwise: any shared externalReference (legacy/unconstrained
 *     shape — money steps still require a wallet upstream)
 */
export const matchActor = (
  expected: ActorRef,
  given: ActorRef,
  chainId?: number,
): ActorMatch => {
  if (expected.type !== given.type) return { ok: false };
  const want = walletRefsOf(expected, chainId);
  if (want.length > 0) {
    const got = new Map(
      walletRefsOf(given, chainId).map((r) => [
        `${r.namespace}#${r.value.toLowerCase()}`,
        r,
      ]),
    );
    const matched = want.find((w) =>
      got.has(`${w.namespace}#${w.value.toLowerCase()}`),
    );
    if (!matched) return { ok: false };
    return {
      ok: true,
      matchedWallet: {
        namespace: matched.namespace,
        value: matched.value.toLowerCase(),
      },
    };
  }
  const ok = expected.externalReferences.some((ra) =>
    given.externalReferences.some((rb) => refKey(rb) === refKey(ra)),
  );
  return { ok };
};

/**
 * sameActor — kept for callers that only need the boolean (the
 * executor-facing matched wallet is dropped).
 */
export const sameActor = (
  expected: ActorRef,
  given: ActorRef,
  chainId?: number,
): boolean => matchActor(expected, given, chainId).ok;

const DEFAULT_MONEY_PREFIXES: readonly string[] = ["supply-chain."];

/**
 * The ownership leg (R2 H-1): resolve the tagged lookup verdict and
 * match the caller against it. Returns either a deny CheckResult or
 * the matched wallet on success. "undefined" from the lookup is a
 * lookup FAILURE — fail closed, never "unconstrained".
 */
export async function ownership(
  command: ExecutionCommand,
  ctx: Pick<
    CheckContext,
    "expectedActor" | "moneyStepPrefixes" | "runtimeChainId"
  >,
  step: RuntimeProcessStep | undefined,
  instance: ProcessInstance | undefined,
): Promise<
  | { denied: CheckResult }
  | { matchedWallet?: { namespace: string; value: string } }
> {
  const denyOf = (code: string, msg: string): { denied: CheckResult } => ({
    denied: deny(code, msg),
  });
  const want = await ctx.expectedActor!(command, {
    step,
    instance,
  });
  if (want === undefined || want === null) {
    return denyOf(
      CHECK_DENY.ACTOR_LOOKUP_UNRESOLVED,
      `expectedActor lookup could not decide for "${command.stepId}"`,
    );
  }
  if (want.kind === "none") {
    return denyOf(
      CHECK_DENY.STEP_LOCKED,
      `step "${command.stepId}" is locked — no actor may mutate it`,
    );
  }
  // Money prefixes are ADDITIVE (R3 H-4): defaults can never be
  // weakened by wiring — extra prefixes only extend coverage.
  const money = [...DEFAULT_MONEY_PREFIXES, ...(ctx.moneyStepPrefixes ?? [])]
    .some((p) => step?.stepType.startsWith(p));
  if (want.kind === "any") {
    // Explicitly unconstrained — no actor check, but a money step
    // still needs a wallet to act as (R3 H-1): an unconstrained
    // caller must carry a deployment-chain wallet ref.
    if (money) {
      const w = walletRefsOf(command.actorRef, ctx.runtimeChainId)[0];
      if (!w) {
        return denyOf(
          CHECK_DENY.ACTOR_WALLET_REQUIRED,
          `step "${command.stepId}" requires a wallet-bound actor on the deployment chain`,
        );
      }
      return { matchedWallet: { namespace: w.namespace, value: w.value.toLowerCase() } };
    }
    return {};
  }
  const m = matchActor(want.actor, command.actorRef, ctx.runtimeChainId);
  if (!m.ok) {
    return denyOf(
      CHECK_DENY.ACTOR_MISMATCH,
      `command actor is not the step owner for "${command.stepId}"`,
    );
  }
  // Money steps act onchain — the expected identity must carry a
  // wallet on the deployment chain (a wallet-less expectation is a
  // wiring bug that would let a non-wallet actor spend).
  if (money && !m.matchedWallet) {
    return denyOf(
      CHECK_DENY.ACTOR_WALLET_REQUIRED,
      `step "${command.stepId}" requires a wallet-bound actor on the deployment chain`,
    );
  }
  return m.matchedWallet ? { matchedWallet: m.matchedWallet } : {};
}

/**
 * RetryStep re-derivation (R4 audit H-1): the executor must run the
 * FAILED command's stored payload — a SYSTEM marker with an empty
 * payload fails the adapter schema and carries no wallet, so the
 * terminal money states were unreachable (unrecoverable). The
 * stored command's actorRef was authenticated at its dispatch, so
 * re-running the ownership leg AS that actor is the honest
 * authority model: the operator authorized the retry at the route,
 * the step executes as its original verified actor.
 */
export async function retryActorLeg(
  command: ExecutionCommand,
  ctx: Pick<
    CheckContext,
    "expectedActor" | "allowUnconstrainedActor" | "moneyStepPrefixes" | "runtimeChainId"
  >,
  step: RuntimeProcessStep,
  instance: ProcessInstance,
  history: JournalEntryView[],
  failedSteps: ReadonlySet<string>,
): Promise<
  | { denied: CheckResult }
  | {
      executeAs: ExecutionCommand;
      matchedWallet?: { namespace: string; value: string };
    }
> {
  if (!failedSteps.has(command.stepId)) {
    return {
      denied: deny(
        CHECK_DENY.RETRY_NOT_FAILED,
        `step "${command.stepId}" is not FAILED on ${instance.id} — nothing to retry`,
      ),
    };
  }
  const lastFailed = [...history]
    .reverse()
    .find((h) => h.stepId === command.stepId && h.status === "FAILED");
  const orig = lastFailed ? parseExecutionCommand(lastFailed.payload) : null;
  if (!orig?.ok) {
    return {
      denied: deny(
        CHECK_DENY.RETRY_SOURCE_MALFORMED,
        `cannot re-derive actor for step "${command.stepId}" — stored command payload is malformed`,
      ),
    };
  }
  const original = orig.command;
  // A failed sys command retries as SYSTEM — no actor ownership leg.
  if (isSystemKind(original.kind)) return { executeAs: original };
  if (!ctx.expectedActor && !ctx.allowUnconstrainedActor) {
    return {
      denied: deny(
        CHECK_DENY.ACTOR_LOOKUP_UNCONFIGURED,
        "no expectedActor lookup configured for a retried domain command",
      ),
    };
  }
  if (ctx.expectedActor) {
    const own = await ownership(original, ctx, step, instance);
    if ("denied" in own) return { denied: own.denied };
    return { executeAs: original, matchedWallet: own.matchedWallet };
  }
  return { executeAs: original };
}
