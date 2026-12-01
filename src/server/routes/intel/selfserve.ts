// EPIC-262 (SLICE-262-38): self-serve registration — the missing half
// of the wp.org funnel (SELFSERVE-ONBOARDING.md, D-262-Q50…Q56).
//
// POST /selfserve/register — a plugin with NO key proves installation
// control by exposing a one-time nonce over its REST route; the server
// probes the domain and on match mints/rotates a site_key under a
// per-domain tenant with a `trial` plan (Q52r). Synchronous round-trip
// (Q51); re-registration rotates — the lost-key recovery path (Q53).
import type { Hono } from "hono";
import { safeFetch } from "../../../agent-readiness/scanner/ssrf/safe-fetch";
import type { IntelRouteDeps } from "./index";
import {
  baseUrl,
  checkVerifyToken,
  issueSelfserveKey,
  onboardPage,
  signVerifyToken,
} from "./selfserve-bridge";

// Q52 revision: entitlements are per-TENANT and the trial plan covers
// exactly 1 site — so each self-serve registration gets its own tenant
// (ss-{domain}), otherwise a second registration would reset coverage
// and evict the first site. Tenant-per-domain is also the natural
// upgrade unit when a self-serve user converts to a paid plan.
const NONCE_PATH = "/wp-json/agentbadge/v1/nonce";
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// v1 rate limits (Q55) — in-memory sliding windows; the prod deployment
// is a single machine, so process-local buckets are accurate. A second
// machine would need a shared bucket — flagged in the epic doc.
const RATE = {
  perIpPerDay: 10,
  perDomainPerDay: 3,
  windowMs: 86_400_000,
};

interface Bucket {
  hits: number[];
}
function limited(
  buckets: Map<string, Bucket>,
  key: string,
  max: number,
  nowMs: number,
): boolean {
  const b = buckets.get(key) ?? { hits: [] };
  b.hits = b.hits.filter((t) => nowMs - t < RATE.windowMs);
  if (b.hits.length >= max) {
    buckets.set(key, b);
    return true;
  }
  b.hits.push(nowMs);
  buckets.set(key, b);
  return false;
}

const ipBuckets = new Map<string, Bucket>();
const domainBuckets = new Map<string, Bucket>();

/** Test-only: registration buckets are process state — suites sharing
 *  one module instance need a clean slate per case. */
export function resetSelfserveRateLimits(): void {
  ipBuckets.clear();
  domainBuckets.clear();
}

function clientIp(c: {
  req: { header(name: string): string | undefined };
}): string {
  // fly.io terminates TLS and appends x-forwarded-for; the right-most
  // untrusted entries are stripped by the edge, first entry is client.
  const fwd = c.req.header("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return c.req.header("fly-client-ip") ?? "unknown";
}


export interface NonceProbeResult {
  ok: boolean;
  scheme: "https" | "http" | null;
  nonce: string | null;
  error?: string;
}

export type NonceProbe = (domain: string) => Promise<NonceProbeResult>;

export const probeNonceEndpoint: NonceProbe = async (domain) => {
  for (const scheme of ["https", "http"] as const) {
    try {
      const r = await safeFetch(`${scheme}://${domain}${NONCE_PATH}`, {
        timeout: { connect: 4_000, total: 8_000 },
        maxRedirects: 2,
        maxResponseSize: 8_192,
      });
      if (r.status !== 200) {
        return { ok: false, scheme, nonce: null, error: `probe_status_${r.status}` };
      }
      const body = JSON.parse(r.bodyText) as { nonce?: unknown };
      if (typeof body.nonce === "string") {
        return { ok: true, scheme, nonce: body.nonce };
      }
      return { ok: false, scheme, nonce: null, error: "probe_no_nonce_field" };
    } catch (e) {
      // https failure falls through to the http attempt; http failure
      // is terminal (site unreachable / SSRF-blocked / TLS-broken).
      if (scheme === "http") {
        return {
          ok: false,
          scheme: null,
          nonce: null,
          error: `probe_unreachable:${(e as Error).message.slice(0, 80)}`,
        };
      }
    }
  }
  return { ok: false, scheme: null, nonce: null, error: "probe_unreachable" };
};

export function registerSelfserveRoutes(
  app: Hono,
  deps: IntelRouteDeps,
): void {
  app.post("/selfserve/register", async (c) => {
    if (
      !deps.registry ||
      !deps.registryStores ||
      !deps.entitlement ||
      !deps.entitlementEvents
    ) {
      return c.json(
        {
          error: "selfserve_unavailable",
          message: "selfserve registration stores are not configured",
        },
        503,
      );
    }

    let body: { domain?: unknown; nonce?: unknown; plugin_version?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "bad_json", message: "expected JSON body" }, 400);
    }
    const domain =
      typeof body.domain === "string" ? body.domain.trim().toLowerCase() : "";
    const nonce = typeof body.nonce === "string" ? body.nonce : "";
    if (!DOMAIN_RE.test(domain)) {
      return c.json(
        { error: "bad_domain", message: "domain must be a public hostname" },
        400,
      );
    }
    if (!NONCE_RE.test(nonce)) {
      return c.json(
        { error: "bad_nonce", message: "nonce must be 16..128 base64url chars" },
        400,
      );
    }

    // Q55 — rate limits before any outbound probe work.
    const nowMs = Date.now();
    if (limited(ipBuckets, clientIp(c), RATE.perIpPerDay, nowMs)) {
      return c.json(
        { error: "rate_limited", message: "too many registrations from this IP" },
        429,
      );
    }
    if (limited(domainBuckets, domain, RATE.perDomainPerDay, nowMs)) {
      return c.json(
        { error: "rate_limited", message: "too many rotations for this domain" },
        429,
      );
    }

    // Q50 — the probe: installation control IS the registration proof.
    const probe = await (deps.nonceProbe ?? probeNonceEndpoint)(domain);
    if (!probe.ok) {
      // Q57 — anti-bot hosts can never be probed from datacenter IPs;
      // offer the browser-bridge: the admin's own browser reads the
      // nonce endpoint and posts it back (see /onboard + /confirm).
      const bt = signVerifyToken(domain, nonce, nowMs);
      return c.json(
        {
          error: "probe_failed",
          message:
            "could not read the agentbadge nonce endpoint on this domain — is the plugin active and the site publicly reachable?",
          detail: probe.error,
          browser_verify_url: `${baseUrl()}/api/intel/onboard?bt=${encodeURIComponent(bt)}`,
        },
        422,
      );
    }
    if (probe.nonce !== nonce) {
      return c.json(
        {
          error: "nonce_mismatch",
          message: "the nonce exposed by the site does not match the request",
        },
        403,
      );
    }

    const issued = await issueSelfserveKey(deps, domain);
    if (issued.status === 200) issued.body.probe_scheme = probe.scheme;
    return c.json(issued.body as Record<string, unknown>, issued.status as 200);
  });

  // Q57 — browser-bridge confirm: the onboard page posts the nonce it
  // observed on the domain plus the signed token from the 422 response.
  // Signature + expiry + nonce match ⇒ identical proof to the probe.
  app.post("/selfserve/confirm", async (c) => {
    if (
      !deps.registry ||
      !deps.registryStores ||
      !deps.entitlement ||
      !deps.entitlementEvents
    ) {
      return c.json({ error: "selfserve_unavailable" }, 503);
    }
    let body: { bt?: unknown; nonce?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "bad_json" }, 400);
    }
    const bt = typeof body.bt === "string" ? body.bt : "";
    const observed = typeof body.nonce === "string" ? body.nonce : "";
    const parsed = checkVerifyToken(bt, Date.now());
    if (!parsed) {
      return c.json(
        { error: "token_invalid", message: "verification token is invalid or expired — restart the connection in wp-admin" },
        403,
      );
    }
    if (observed !== parsed.nonce) {
      return c.json(
        { error: "nonce_mismatch", message: "the nonce exposed by the site does not match the registration" },
        403,
      );
    }
    const issued = await issueSelfserveKey(deps, parsed.domain);
    return c.json(issued.body as Record<string, unknown>, issued.status as 200);
  });

  // The onboard page itself — static HTML+JS, no build step. Reads the
  // nonce endpoint cross-origin (plugin sends ACAO for our origin) and
  // posts it to /selfserve/confirm. On success renders the minted key
  // for copy-paste into wp-admin — stateless end to end.
  app.get("/onboard", (c) => {
    const bt = c.req.query("bt") ?? "";
    const parsed = checkVerifyToken(bt, Date.now());
    if (!parsed) {
      return c.html(
        "<h1>Verification link expired</h1><p>Restart the connection from your wp-admin — the link is valid for 15 minutes.</p>",
        410,
      );
    }
    return c.html(onboardPage(bt, parsed.domain));
  });
}

