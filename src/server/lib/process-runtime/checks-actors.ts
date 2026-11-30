/**
 * SLICE-245-9 (EPIC-245): actor identity helpers — split from
 * checks.ts for the max-lines limit (same module; checks.ts
 * re-exports sameActor so the import surface is unchanged).
 */
import type { ActorRef, ExternalReference } from "./types";

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
/** Wallet refs ride as eip155:<chainId>/wallet — the walletRef()
 *  shape the auth layer and the agent-identity resolver produce. */
const EIP155_NS_RE = /^eip155:\d+$/;

export const isWalletRef = (r: ExternalReference): boolean =>
  r.referenceType === "wallet" && EIP155_NS_RE.test(r.namespace) && EVM_RE.test(r.value);

const refKey = (r: ExternalReference): string =>
  `${r.namespace}#${r.referenceType}#${
    EVM_RE.test(r.value) ? r.value.toLowerCase() : r.value
  }`;

/** Wallet identities, chain-scoped — the same address on a different
 *  chain is a different identity (project convention, resolver/helpers). */
const evmRefs = (a: ActorRef): Set<string> =>
  new Set(
    a.externalReferences
      .filter(isWalletRef)
      .map((r) => `${r.namespace}#${r.value.toLowerCase()}`),
  );

/**
 * Two ActorRefs are the same actor iff they share an externalReference —
 * with one money-safety tightening (245-9 audit C-1): when the EXPECTED
 * actor carries an eip155/address, the command actor must carry that
 * exact address. Otherwise a caller could match on a benign shared ref
 * (did:web) while the adapter settles through a different, prepended
 * 0x identity the auth check never compared.
 */
export const sameActor = (expected: ActorRef, given: ActorRef): boolean => {
  const want = evmRefs(expected);
  if (want.size > 0) {
    const got = evmRefs(given);
    if (![...want].some((w) => got.has(w))) return false;
  }
  return expected.externalReferences.some((ra) =>
    given.externalReferences.some((rb) => refKey(rb) === refKey(ra)),
  );
};
