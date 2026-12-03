/**
 * SLICE-234-48: durable spend-decision layer over the SpendLedger.
 *
 * Problem (MMF OWN-4 / L01–L03/L27/L29): retry of one logical spend
 * after timeout/5xx created a second `reserved` entry and re-ate cap
 * space — `refId` is correlation-only, never a dedup key.
 *
 * Design (deviation from the slice's "separate store" letter, true to
 * its intent): the DECISION RECORD IS the ledger entry. Every keyed
 * decision gets a deterministic entry id derived from
 * (wallet,kind,idempotencyKey); all ledger backends are id-unique
 * insert-or-ignore by construction, so the ledger primary key IS the
 * atomic claim. No dual-write inconsistency is possible — decision
 * and spend record can never diverge. The ledger stays append-only;
 * nothing is replaced. In-flight state is the entry's own `reserved`
 * state; terminal states ARE the completed decision.
 *
 * Semantics (mirrors agent-fault-lab contract.py conceptually):
 *  - same key + same digest, terminal entry  → REPLAY: stored
 *    decision + existing spendEntryId, no second reserve.
 *  - same key + same digest, reserved entry  → IN-FLIGHT: bounded
 *    wait; terminal → replay, still reserved → honest retry status.
 *  - same key + different digest             → CONFLICT, zero writes.
 *  - no key                                  → non-deduped control
 *    (intentional repeat purchases never coalesce).
 *
 * Request equality: canonical sorted-key JSON digest over the
 * REQUESTED amount (never effective/clamped) + kind + refId +
 * caller payload — a retry after clamp must not look like a new
 * request (MMF v0.5 §7/K14/K15).
 *
 * Keys: explicit caller key (Idempotency-Key) for envelope-gate/
 * direct callers; x402 key derives from the verified payment identity
 * (network,payer,nonce) — never the static path refId.
 *
 * Cap-accounting note (honest edge): replay of a FAILED/RELEASED
 * entry reuses the original reservation's accounting — same logical
 * spend, one reservation. The retry re-executes the payment on rails
 * that carry their own idempotency (x402 EIP-3009 nonce is consumable
 * exactly once); this layer guarantees only the ledger/cap side.
 */
import { createHash } from "node:crypto";

import type { SpendEntry, SpendKind, SpendLedger } from "./ledger";

/** Canonical sorted-key JSON — key-order independent digest input. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

export function requestDigest(parts: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(parts)).digest("hex");
}

/** Deterministic entry id for a keyed decision — `spk_` prefix keeps
 *  keyed entries visually distinct from random `sp_` ones. */
export function keyedSpendId(
  wallet: string,
  kind: SpendKind,
  key: string,
): string {
  const h = createHash("sha256")
    .update(`${wallet.toLowerCase()}|${kind}|${key}`)
    .digest("hex")
    .slice(0, 24);
  return `spk_${h}`;
}

export interface SpendClaim {
  key: string;
  digest: string;
}

export type ClaimOutcome =
  | { outcome: "claimed" }
  | { outcome: "replay"; entry: SpendEntry }
  | { outcome: "conflict"; entry: SpendEntry }
  | { outcome: "in_flight"; entry: SpendEntry };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Insert-or-read the keyed decision entry. Caller builds the full
 * reserved entry shell (amounts/venue/clamp fields) — the digest and
 * key are attached here. `wallet` is required as the db scan hint.
 *
 * In-flight policy: bounded wait (default ~2s, 100ms polls). A still-
 * reserved entry after the wait is honestly reported as in_flight —
 * NEVER parallel-forwarded into a second reserve. Crash recovery is
 * fail-closed: an expired/abandoned in-flight entry never converts to
 * an allow silently; the retry sees either a terminal decision or an
 * in_flight/conflict status.
 */
export async function claimKeyedEntry(
  ledger: SpendLedger,
  entry: SpendEntry,
  claim: SpendClaim,
  opts?: { waitMs?: number; pollMs?: number },
): Promise<ClaimOutcome> {
  const keyed: SpendEntry = {
    ...entry,
    idempotencyKey: claim.key,
    requestDigest: claim.digest,
  };
  const won = await ledger.insertIfAbsent(keyed);
  if (won) return { outcome: "claimed" };

  const first = await ledger.get(entry.id, entry.wallet);
  if (!first) {
    // Lost the insert yet nothing readable — backend inconsistency;
    // fail closed, never silently re-reserve.
    throw new Error(
      `spend-decision: lost claim but entry ${entry.id} unreadable`,
    );
  }
  if (first.requestDigest !== claim.digest) {
    return { outcome: "conflict", entry: first };
  }
  if (first.state !== "reserved") return { outcome: "replay", entry: first };

  // In-flight: bounded wait for the first caller to complete.
  const waitMs = opts?.waitMs ?? 2_000;
  const pollMs = opts?.pollMs ?? 100;
  const deadline = Date.now() + waitMs;
  let cur = first;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    cur = (await ledger.get(entry.id, entry.wallet)) ?? cur;
    if (cur.state !== "reserved") return { outcome: "replay", entry: cur };
  }
  return { outcome: "in_flight", entry: cur };
}

/** Digest input canonical for a begin() call — REQUESTED amount, not
 *  the effective/clamped value, plus caller-supplied payload parts. */
export function beginDigestParts(args: {
  wallet: string;
  kind: SpendKind;
  requestedAmountUsd: number;
  refId: string;
  payload?: unknown;
}): Record<string, unknown> {
  return {
    wallet: args.wallet.toLowerCase(),
    kind: args.kind,
    requestedAmountUsd: args.requestedAmountUsd,
    refId: args.refId,
    ...(args.payload !== undefined
      ? { payload: args.payload as unknown }
      : {}),
  };
}

/** Outcome of a keyed reserve attempt inside enforcer.begin — the
 *  enforcer maps typed outcomes onto HTTP responses; entry/replay
 *  carry the ledger truth. */
export type KeyedReserveResult =
  | { kind: "claimed"; entry: SpendEntry }
  | { kind: "replay"; entry: SpendEntry }
  | { kind: "conflict" }
  | { kind: "in_flight" };

/**
 * enforcer.begin helper — build the deterministic-id reserved shell,
 * claim it, and normalize the outcome. `args.amountUsd` is the
 * EFFECTIVE (post-clamp) verdict amount, per D6/D7; the digest input
 * uses the REQUESTED amount via `digestPayload`.
 */
export async function keyedBeginReserve(
  ledger: SpendLedger,
  args: {
    wallet: `0x${string}`;
    kind: SpendKind;
    refId: string;
    effectiveAmountUsd: number;
    venueId?: string;
    clamped?: { requested: number; cap: number };
    digestParts: Record<string, unknown>;
    key: string;
  },
): Promise<KeyedReserveResult> {
  const shell: SpendEntry = {
    id: keyedSpendId(args.wallet, args.kind, args.key),
    wallet: args.wallet,
    amountUsd: args.effectiveAmountUsd,
    kind: args.kind,
    refId: args.refId,
    state: "reserved",
    at: Date.now(),
    ...(args.venueId ? { venueId: args.venueId } : {}),
    ...(args.clamped
      ? {
          clamped: true,
          requestedAmountUsd: args.clamped.requested,
          effectiveCapUsd: args.clamped.cap,
        }
      : {}),
  };
  const claim = await claimKeyedEntry(ledger, shell, {
    key: args.key,
    digest: requestDigest(args.digestParts),
  });
  switch (claim.outcome) {
    case "claimed":
      return { kind: "claimed", entry: shell };
    case "replay":
      return { kind: "replay", entry: claim.entry };
    case "conflict":
      return { kind: "conflict" };
    default:
      return { kind: "in_flight" };
  }
}
