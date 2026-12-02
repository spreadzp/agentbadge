import type { SemanticChecker, SemanticCheckResult, Snapshots } from "./helpers";
import { parseJsonBody } from "./helpers";

export interface LiveChallengeAttempt {
  endpoint: string;
  method: string;
  status: number;
  accepts: unknown[] | null;
  mppQuotes: unknown[];
  headers: Record<string, string>;
  observedAt?: string;
}

export interface LiveChallengeInputs {
  attempts: LiveChallengeAttempt[];
  probesSeen: number;
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k.toLowerCase()] = v;
  }
  return out;
}

function nonEmptyArray(value: unknown): unknown[] | null {
  return Array.isArray(value) && value.length > 0 ? value : null;
}

export function collectLiveChallengeInputs(sources: Snapshots): LiveChallengeInputs | null {
  const x402Snap = sources["x402"] ?? null;
  if (!x402Snap) return null;
  const doc = parseJsonBody(x402Snap);
  if (typeof doc !== "object" || doc === null) return null;

  const probes = (doc as Record<string, unknown>).probes;
  if (!Array.isArray(probes)) return { attempts: [], probesSeen: 0 };

  const attempts: LiveChallengeAttempt[] = [];
  for (const probe of probes) {
    if (typeof probe !== "object" || probe === null) continue;
    const p = probe as Record<string, unknown>;
    const endpoint = typeof p.endpoint === "string" ? p.endpoint : "";
    const method = typeof p.method === "string" ? p.method : "GET";
    const rawAttempts = Array.isArray(p.attempts) ? p.attempts : [];
    for (const raw of rawAttempts) {
      if (typeof raw !== "object" || raw === null) continue;
      const a = raw as Record<string, unknown>;
      attempts.push({
        endpoint,
        method,
        status: typeof a.status === "number" ? a.status : 0,
        accepts: nonEmptyArray(a.accepts),
        mppQuotes: Array.isArray(a.mppQuotes) ? a.mppQuotes : [],
        headers: stringRecord(a.headers),
        ...(typeof a.observedAt === "string" ? { observedAt: a.observedAt } : {}),
      });
    }
  }
  return { attempts, probesSeen: probes.length };
}

function detail(verdict: string, attempts: LiveChallengeAttempt[], summary: string): string {
  const endpoints = [...new Set(attempts.map((a) => a.endpoint).filter(Boolean))];
  return JSON.stringify({
    verdict,
    summary,
    endpoints,
    attempts: attempts.length,
  });
}

function noInputs(inputs: LiveChallengeInputs | null): boolean {
  return !inputs || inputs.probesSeen === 0;
}

function live402Attempts(inputs: LiveChallengeInputs): LiveChallengeAttempt[] {
  return inputs.attempts.filter((a) => a.status === 402);
}

function decodable(a: LiveChallengeAttempt): boolean {
  return (a.accepts?.length ?? 0) > 0 || a.mppQuotes.length > 0;
}

function paymentHeaderPresent(headers: Record<string, string>): boolean {
  const wwwAuthenticate = headers["www-authenticate"];
  return Boolean(
    headers["payment-required"] ||
    headers["payment-signature"] ||
    headers["x-payment"] ||
    headers["x-payment-response"] ||
    (wwwAuthenticate && /(?:^|,)\s*Payment\b/i.test(wwwAuthenticate))
  );
}

export const checkerX402Live402: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = collectLiveChallengeInputs(sources);
  if (noInputs(inputs)) {
    return { outcome: "no_source", detail: "No x402 live probe attempts available" };
  }
  const live = live402Attempts(inputs!);
  if (live.length === 0) {
    return {
      outcome: "absent",
      detail: detail("no_live_402", inputs!.attempts, "Probe attempts ran but no endpoint returned HTTP 402"),
    };
  }
  return {
    outcome: "found",
    detail: detail("live_402_observed", live, "A probed paid endpoint returned HTTP 402"),
  };
};

export const checkerX402ChallengeDecodable: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = collectLiveChallengeInputs(sources);
  if (noInputs(inputs)) {
    return { outcome: "no_source", detail: "No x402 live probe attempts available" };
  }
  const live = live402Attempts(inputs!);
  if (live.length === 0) {
    return {
      outcome: "absent",
      detail: detail("no_live_402", inputs!.attempts, "No HTTP 402 challenge was observed"),
    };
  }
  const decodableAttempts = live.filter(decodable);
  if (decodableAttempts.length > 0) {
    return {
      outcome: "found",
      detail: detail("challenge_decodable", decodableAttempts, "A live HTTP 402 challenge carried decodable payment requirements"),
    };
  }
  return {
    outcome: "partial",
    detail: detail("challenge_not_decodable", live, "HTTP 402 was observed but no accepts or MPP payment quotes could be decoded"),
  };
};

export const checkerX402PaymentHeader: SemanticChecker = (sources): SemanticCheckResult => {
  const inputs = collectLiveChallengeInputs(sources);
  if (noInputs(inputs)) {
    return { outcome: "no_source", detail: "No x402 live probe attempts available" };
  }
  const live = live402Attempts(inputs!);
  if (live.length === 0) {
    return {
      outcome: "absent",
      detail: detail("no_live_402", inputs!.attempts, "No HTTP 402 challenge was observed"),
    };
  }
  const withHeader = live.filter((a) => paymentHeaderPresent(a.headers));
  if (withHeader.length > 0) {
    return {
      outcome: "found",
      detail: detail("payment_header_present", withHeader, "A live HTTP 402 challenge carried a payment-signalling response header"),
    };
  }
  const bodyOnly = live.filter(decodable);
  if (bodyOnly.length > 0) {
    return {
      outcome: "partial",
      detail: detail("payment_payload_in_body", bodyOnly, "HTTP 402 carried a decodable payment payload but no payment-signalling response header"),
    };
  }
  return {
    outcome: "absent",
    detail: detail("payment_header_absent", live, "HTTP 402 was observed without a payment-signalling response header"),
  };
};
