/**
 * EPIC-260 / SLICE-260-2 — GitHub webhook signature verification.
 *
 *   X-Hub-Signature-256: sha256=<hmac-sha256-hex>
 *
 * computed over the RAW request body with the webhook secret
 * (PD_GITHUB_WEBHOOK_SECRET). GitHub's scheme carries no timestamp —
 * replay protection is the delivery-id dedupe upstream, so the
 * signature is purely "did GitHub's secret holder send these bytes".
 * Verification runs BEFORE JSON.parse: an unsigned body is never
 * interpreted at all (D-260-20.4).
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const GH_SIGNATURE_HEADER = "x-hub-signature-256";
export const GH_EVENT_HEADER = "x-github-event";
export const GH_DELIVERY_HEADER = "x-github-delivery";

/** `sha256=<hex>` → expected hmac over rawBody; timing-safe compare. */
export function verifyGitHubSignature(
  secret: string,
  signatureHeader: string | null | undefined,
  rawBody: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const gotHex = signatureHeader.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(gotHex)) return false;
  const expected = createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest();
  const got = Buffer.from(gotHex, "hex");
  return expected.length === got.length && timingSafeEqual(expected, got);
}

/** Env-bound secret accessor — undefined when unconfigured (the
 *  intake answers 503, honest surface-absent; a missing secret must
 *  never silently accept). */
export function githubWebhookSecret(): string | undefined {
  const v = process.env.PD_GITHUB_WEBHOOK_SECRET;
  return v && v.trim() !== "" ? v : undefined;
}
