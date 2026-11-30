/** SLICE-282-3: `X402-Receipt-Auth` verification (draft x402receipt1 §6).
 *  Zero-IO core — chain probes (getCode, isValidSignature) are injected.
 *  Message binds the full query: EIP-712 ReceiptPull typed data preferred,
 *  EIP-191 personal_sign canonical-JSON fallback. EOA via ecrecover,
 *  contract wallets via ERC-1271 eth_call; ERC-6492 → unsupported_wallet.
 *  Freshness §6.2: window ≤300s, not expired, issuedAt ≤ now+60s skew.
 *  Replay: caller inserts the returned sigHash atomically (C3/C14). */

import { createHash } from "node:crypto";
import {
  hashMessage,
  hashTypedData,
  recoverMessageAddress,
  recoverTypedDataAddress,
} from "viem";

// ---------- wire types ----------

export interface ReceiptPullQuery {
  /** CAIP-2, e.g. "eip155:5042002". */
  network: string;
  /** Lowercase 0x address. */
  payer: string;
  /** bytes32 — EIP-3009 auth nonce, or the txHash on self-settle. */
  nonce: string;
  /** Optional settlement tx hint (C15: never evidence). */
  tx?: string;
}

export interface ReceiptPullAuth {
  issuedAt: number;
  expiresAt: number;
  /** null/zero-hex when the seller issued no challenge (6.3 deferred). */
  challenge: string | null;
  signature: string;
}

export const MAX_WINDOW_SEC = 300;
export const FUTURE_SKEW_SEC = 60;

export type AuthReject = "malformed" | "stale_window" | "expired"
  | "future_issued" | "window_too_wide" | "unsupported_wallet" | "bad_signature";

export type AuthOutcome =
  | { ok: true; sigHash: string; probedContract?: true }
  | { ok: false; reason: AuthReject; probedContract?: true };

// ---------- parse + freshness ----------

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_RE = /^0x[0-9a-fA-F]+$/;
const BYTES32_STRICT_RE = /^0x[0-9a-fA-F]{64}$/;
/** arc-audit M1/M-nits: cap wire sizes — a malformed header must
 *  never reach BigInt/hashTypedData with attacker-chosen lengths. */
const MAX_HEADER_B64_LEN = 2048;
const MAX_SIG_HEX_LEN = 4098; // 0x + 2048 bytes — ERC-1271 sigs can be long

export function parseAuthHeader(
  header: string | undefined | null,
): ReceiptPullAuth | null {
  if (!header || header.length > MAX_HEADER_B64_LEN || !B64URL_RE.test(header))
    return null;
  let parsed: unknown;
  try {
    const s = header.replace(/-/g, "+").replace(/_/g, "/");
    parsed = JSON.parse(Buffer.from(s, "base64").toString("utf-8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const a = parsed as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isSafeInteger(v)
      ? v
      : typeof v === "string" && /^\d+$/.test(v)
        ? Number(v)
        : NaN;
  const issuedAt = num(a.issuedAt);
  const expiresAt = num(a.expiresAt);
  const signature = a.signature;
  const challenge = a.challenge;
  if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt))
    return null;
  // A zero/negative window is meaningless — and BigInt(1.5) throws
  // downstream if fractional values ever get this far (M1).
  if (issuedAt < 0 || expiresAt < 0 || issuedAt >= expiresAt) return null;
  if (typeof signature !== "string" || signature.length > MAX_SIG_HEX_LEN
    || !HEX_RE.test(signature))
    return null;
  if (challenge !== null && challenge !== undefined
    && (typeof challenge !== "string" || !BYTES32_STRICT_RE.test(challenge)))
    return null;
  return {
    issuedAt,
    expiresAt,
    challenge: challenge ? challenge.toLowerCase() : null,
    signature,
  };
}

export function checkFreshness(
  auth: ReceiptPullAuth,
  nowSec: number,
): AuthReject | null {
  if (auth.expiresAt - auth.issuedAt > MAX_WINDOW_SEC) return "window_too_wide";
  if (auth.expiresAt <= nowSec) return "expired";
  if (auth.issuedAt > nowSec + FUTURE_SKEW_SEC) return "future_issued";
  return null;
}

// ---------- signed-message construction ----------

export const RECEIPT_PULL_TYPES = {
  ReceiptPull: [
    { name: "origin", type: "string" },
    { name: "network", type: "string" },
    { name: "payer", type: "address" },
    { name: "nonce", type: "bytes32" },
    { name: "tx", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "challenge", type: "bytes32" },
  ],
} as const;

const ZERO_BYTES32 = `0x${"0".repeat(64)}` as `0x${string}`;

/** bytes32 the client must sign for an absent optional field. */
const bytes32Or = (v: string | null | undefined): `0x${string}` =>
  v && /^0x[0-9a-fA-F]{64}$/i.test(v) ? `0x${v.slice(2).toLowerCase()}` : ZERO_BYTES32;

export interface ReceiptPullTypedData {
  domain: { name: string; version: string; chainId: number };
  types: typeof RECEIPT_PULL_TYPES;
  primaryType: "ReceiptPull";
  message: {
    origin: string; network: string; payer: `0x${string}`;
    nonce: `0x${string}`; tx: `0x${string}`;
    issuedAt: bigint; expiresAt: bigint; challenge: `0x${string}`;
  };
}

export function buildReceiptPullMessage(
  query: ReceiptPullQuery,
  auth: ReceiptPullAuth,
  origin: string,
): ReceiptPullTypedData {
  const chainId = Number(query.network.split(":")[1]);
  return {
    domain: {
      name: "x402 receipt pull",
      version: "1",
      chainId,
    },
    types: RECEIPT_PULL_TYPES,
    primaryType: "ReceiptPull",
    message: {
      origin,
      network: query.network,
      payer: query.payer as `0x${string}`,
      nonce: query.nonce as `0x${string}`,
      tx: bytes32Or(query.tx),
      issuedAt: BigInt(auth.issuedAt),
      expiresAt: BigInt(auth.expiresAt),
      challenge: bytes32Or(auth.challenge),
    },
  };
}

/** Canonical JSON of the same ReceiptPull fields for the personal_sign
 *  fallback — keys sorted alphabetically, no whitespace (§6.1). */
export function canonicalAuthJson(
  query: ReceiptPullQuery,
  auth: ReceiptPullAuth,
  origin: string,
): string {
  const m = buildReceiptPullMessage(query, auth, origin).message;
  return JSON.stringify({
    challenge: m.challenge,
    expiresAt: auth.expiresAt,
    issuedAt: auth.issuedAt,
    network: m.network,
    nonce: m.nonce,
    origin: m.origin,
    payer: m.payer,
    tx: m.tx,
    // Domain tag inside the JSON too — a same-shape JSON signed for
    // another protocol must not verify here (arc-audit nit).
    type: "x402receipt1",
  });
}

// ---------- verification ----------

const ERC6492_SUFFIX =
  "6492649264926492649264926492649264926492649264926492649264926492";

/** Chain probes for contract wallets — production wraps viem calls. */
export interface ReceiptAuthChain {
  /** "0x" / null = no code at the address. */
  getCode(address: `0x${string}`): Promise<string | null>;
  /** eth_call isValidSignature(digest, sig) → 0x1626ba7e magic. */
  isValidSignature(
    address: `0x${string}`,
    digest: `0x${string}`,
    signature: `0x${string}`,
  ): Promise<boolean>;
}

const eqAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Full auth verification: freshness outside (route orders it before
 * this call — see flow). Returns the sigHash to consume atomically,
 * or the reject reason the route maps onto a uniform 401.
 */
export async function verifyReceiptPullAuth(args: {
  query: ReceiptPullQuery;
  auth: ReceiptPullAuth;
  origin: string;
  nowSec: number;
  chain?: ReceiptAuthChain;
  sha256?: (hex: string) => string;
}): Promise<AuthOutcome> {
  const { query, auth, origin, nowSec, chain } = args;
  const fresh = checkFreshness(auth, nowSec);
  if (fresh) return { ok: false, reason: fresh };

  const sig = auth.signature;
  if (sig.toLowerCase().endsWith(ERC6492_SUFFIX)) {
    // ERC-6492 counterfactual wallets are deferred (epic); the suffix
    // is the only reliable "contract signature" marker before deploy.
    return { ok: false, reason: "unsupported_wallet" };
  }

  const typed = buildReceiptPullMessage(query, auth, origin);
  const canonical = canonicalAuthJson(query, auth, origin);
  const digest712 = hashTypedData(typed);
  const digest191 = hashMessage(canonical);
  const sha = args.sha256 ?? defaultSha256;

  // EOA recovery — local ecrecover, no IO.
  try {
    const rec = await recoverTypedDataAddress({
      ...typed,
      signature: sig as `0x${string}`,
    });
    if (eqAddr(rec, query.payer)) {
      return { ok: true, sigHash: sha(digest712) };
    }
  } catch {
    /* malformed sig — fall through to 191 */
  }
  try {
    const rec = await recoverMessageAddress({
      message: canonical,
      signature: sig as `0x${string}`,
    });
    if (eqAddr(rec, query.payer)) {
      return { ok: true, sigHash: sha(digest191) };
    }
  } catch {
    /* fall through */
  }

  // Contract wallet: only a deployed contract can answer isValidSignature.
  // probedContract marks the RPC spend — the route charges the rpc
  // bucket for it (arc-audit M2: unauthenticated amplification).
  if (chain) {
    const code = await chain.getCode(query.payer as `0x${string}`).catch(
      () => null,
    );
    if (code && code !== "0x") {
      const a = query.payer as `0x${string}`;
      const s = sig as `0x${string}`;
      try {
        if (await chain.isValidSignature(a, digest712, s)) {
          return { ok: true, sigHash: sha(digest712), probedContract: true };
        }
        if (await chain.isValidSignature(a, digest191, s)) {
          return { ok: true, sigHash: sha(digest191), probedContract: true };
        }
      } catch {
        /* verifier reverted → bad signature */
      }
      return {
        ok: false,
        reason: "bad_signature",
        probedContract: true,
      };
    }
  }
  return { ok: false, reason: "bad_signature" };
}

function defaultSha256(hex: string): string {
  return `0x${createHash("sha256")
    .update(Buffer.from(hex.slice(2), "hex"))
    .digest("hex")}`;
}
