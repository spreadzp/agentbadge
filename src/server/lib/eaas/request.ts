/**
 * SLICE-154-2: request-side helpers for the verdict API —
 * body validation (400 before payment) + sliding-window rate limit
 * (429 before settle). Extracted from routes/eaas/eaas-api.ts (max-lines).
 */

import type { Context } from "hono";
import type { Hex } from "viem";
import { getPolicy, UnknownPolicyError, type PolicyFn } from "./policies";
import { assertWebhookUrl, WebhookSsrfError } from "./webhooks";
import { ErrorCodes, type ErrorCode } from "../error-codes";
import { errorResponse } from "../error-response";

export const HEX32_RE = /^0x[0-9a-fA-F]{64}$/;

/** readiness-scan дороже — per-policy price override. */
export const EXPENSIVE_POLICIES = new Set(["readiness-scan"]);

/* ------------------------------ rate limiter ------------------------------ */

/** Sliding-window limiter: per-consumer key + global bucket. */
export function createRateLimiter(rpm: number) {
  const hits = new Map<string, number[]>();
  const windowMs = 60_000;
  const check = (key: string, limit: number): boolean => {
    const now = Date.now();
    const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    hits.set(key, arr);
    if (arr.length >= limit) return false;
    arr.push(now);
    return true;
  };
  return {
    /** false = exceeded. key = payer/ip; global checked too. */
    allow(key: string): boolean {
      if (!check("__global__", rpm * 10)) return false;
      return check(key, rpm);
    },
  };
}

export function consumerKey(c: Context): string {
  // 180-6 H-1: rate-limit keys must be trustworthy. Only headers
  // injected by the platform/edge — never client-supplied identity
  // (x-wallet) or the client-writable leftmost XFF hop. Without a
  // trusted edge header every caller shares the "anon" bucket — that
  // is the honest default: a deployment needs fly-client-ip,
  // cf-connecting-ip, or x-real-ip from its reverse proxy for per-IP
  // bucketing.
  return (
    c.req.header("fly-client-ip") ??
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-real-ip") ??
    "anon"
  );
}

/* ------------------------------- validation ------------------------------- */

interface VerdictRequestBody {
  policy?: unknown;
  deliverable?: { uri?: unknown; data?: unknown };
  expectedHash?: unknown;
  nonce?: unknown;
  /** SLICE-154-6: async mode — 202 + statusUrl + optional webhook. */
  async?: unknown;
  webhookUrl?: unknown;
}

export interface ParsedVerdictRequest {
  policy: string;
  deliverable: unknown;
  deliverableUri?: string;
  expectedHash?: Hex;
  nonce?: string;
  /** SLICE-154-6: async mode — 202 + statusUrl + optional webhook. */
  async?: boolean;
  webhookUrl?: string;
}

/** Hono context variables: parsed body + settled payment info. */
export interface EaasVariables {
  eaasReq: ParsedVerdictRequest;
  /** Set by requirePayment after successful settle. */
  payment?: { payer?: string; transaction?: string; amount?: string };
  /** SLICE-234-47: verified-not-settled payment on the two-phase path. */
  paymentHandle?: import("../x402-settle-seam").PaymentHandle;
  /** SLICE-154-5: chosen billing tier on POST /api/eaas/subscribe. */
  eaasTier?: string;
  /** SLICE-154-5: set when the call rode the subscription quota path. */
  eaasQuota?: { wallet: string; tier: string; quotaLeft: number };
}

function bad(
  c: Context,
  error: string,
  code: ErrorCode = ErrorCodes.INVALID_INPUT,
): Response {
  // SLICE-234-35: structured 400 contract — {error, code} like the rest
  // of the API surface, so agents can branch on error type.
  return errorResponse(c, 400, code, error);
}

export { bad };

export async function parseBody(
  c: Context,
  maxBytes: number,
  registry?: Record<string, PolicyFn>,
): Promise<ParsedVerdictRequest | Response> {
  let body: VerdictRequestBody;
  try {
    body = (await c.req.json()) as VerdictRequestBody;
  } catch {
    return bad(c, "invalid JSON body", ErrorCodes.INVALID_JSON);
  }

  if (typeof body.policy !== "string" || body.policy.length === 0) {
    return bad(c, "policy is required", ErrorCodes.MISSING_FIELDS);
  }
  try {
    getPolicy(body.policy, registry);
  } catch (e) {
    if (e instanceof UnknownPolicyError) {
      return bad(c, `unknown policy "${body.policy}"`, ErrorCodes.INVALID_INPUT);
    }
    throw e;
  }

  const d = body.deliverable;
  if (typeof d !== "object" || d === null) {
    return bad(c, 'deliverable object required: {"uri"|"data"}', ErrorCodes.MISSING_FIELDS);
  }
  const hasUri = typeof d.uri === "string" && d.uri.length > 0;
  const hasData = d.data !== undefined;
  if (hasUri === hasData) {
    return bad(c, 'exactly one of deliverable.uri or deliverable.data required', ErrorCodes.INVALID_INPUT);
  }
  if (hasUri) {
    try {
      const u = new URL(d.uri as string);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
    } catch {
      return bad(c, "deliverable.uri must be an http(s) URL", ErrorCodes.INVALID_ENDPOINT_URL);
    }
  }
  if (hasData) {
    const size = new TextEncoder().encode(JSON.stringify(d.data)).length;
    if (size > maxBytes) {
      return bad(c, `deliverable.data exceeds ${maxBytes} bytes`, ErrorCodes.INVALID_INPUT);
    }
  }

  let expectedHash: Hex | undefined;
  if (body.expectedHash !== undefined) {
    if (
      typeof body.expectedHash !== "string" ||
      !HEX32_RE.test(body.expectedHash)
    ) {
      return bad(c, "expectedHash must be a 0x-prefixed 32-byte hex", ErrorCodes.INVALID_INPUT);
    }
    expectedHash = body.expectedHash as Hex;
  }
  if (body.policy === "hash-match" && !expectedHash) {
    return bad(c, "expectedHash required for hash-match policy", ErrorCodes.MISSING_FIELDS);
  }

  let nonce: string | undefined;
  if (body.nonce !== undefined) {
    if (typeof body.nonce !== "string" && typeof body.nonce !== "number") {
      return bad(c, "nonce must be a string or number", ErrorCodes.INVALID_INPUT);
    }
    nonce = String(body.nonce);
  }

  // SLICE-154-6: async flag + webhook SSRF check — 400 before payment.
  const async_ = body.async === true;
  let webhookUrl: string | undefined;
  if (body.webhookUrl !== undefined) {
    if (typeof body.webhookUrl !== "string") {
      return bad(c, "webhookUrl must be a string", ErrorCodes.INVALID_INPUT);
    }
    try {
      webhookUrl = assertWebhookUrl(body.webhookUrl).toString();
    } catch (e) {
      return bad(
        c,
        e instanceof WebhookSsrfError ? e.message : "invalid webhookUrl",
      );
    }
    if (!async_) return bad(c, "webhookUrl requires async:true", ErrorCodes.INVALID_INPUT);
  }

  return {
    policy: body.policy,
    deliverable: hasUri ? { uri: d.uri } : { data: d.data },
    deliverableUri: hasUri ? (d.uri as string) : undefined,
    expectedHash,
    nonce,
    ...(async_ ? { async: true } : {}),
    ...(webhookUrl ? { webhookUrl } : {}),
  };
}
