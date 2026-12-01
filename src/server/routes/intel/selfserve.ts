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
import { assignPlan } from "../../lib/intel/entitlement";
import type { IntelRouteDeps } from "./index";

// Q52 revision: entitlements are per-TENANT and the trial plan covers
// exactly 1 site — so each self-serve registration gets its own tenant
// (ss-{domain}), otherwise a second registration would reset coverage
// and evict the first site. Tenant-per-domain is also the natural
// upgrade unit when a self-serve user converts to a paid plan.
const tenantSlugFor = (domain: string) =>
  `ss-${domain.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 60);
const SELFSERVE_PLAN = "trial";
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
      return c.json(
        {
          error: "probe_failed",
          message:
            "could not read the agentbadge nonce endpoint on this domain — is the plugin active and the site publicly reachable?",
          detail: probe.error,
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

    const stores = deps.registryStores;
    const registry = deps.registry;
    const nowIso = new Date().toISOString();

    // Q52r — one tenant per domain: the trial plan covers exactly 1 site
    // per tenant, and tenant-per-domain is the natural upgrade unit.
    const slug = tenantSlugFor(domain);
    const tenant =
      (await stores.tenants.bySlug(slug)) ??
      (await registry.createTenant({
        slug,
        name: `Self-serve: ${domain}`,
      }));

    let site = null;
    const dom = await stores.domains.byHostname(domain);
    if (dom) site = await stores.sites.byId(dom.siteId);
    if (site) {
      // domain re-registered — the site must belong to THIS tenant,
      // otherwise a hijacked/legacy binding would mint keys into the
      // wrong commercial unit.
      const ownerCustomer = await stores.customers.byId(site.customerId);
      if (!ownerCustomer || ownerCustomer.tenantId !== tenant.id) {
        return c.json(
          {
            error: "domain_bound_elsewhere",
            message:
              "this domain is registered under a different account — contact support to transfer",
          },
          409,
        );
      }
    }
    if (!site) {
      const customerName = `auto:${domain}`;
      const customers = await stores.customers.forTenant(tenant.id);
      const customer =
        customers.find((x) => x.name === customerName) ??
        (await registry.createCustomer(tenant.id, { name: customerName }));
      site = await registry.createSite(customer.id, { domains: [domain] });
    }

    // Trial window discipline: assigned ONCE. Re-registration rotates
    // the key but never extends the window — otherwise rotation every
    // 30 days is an infinite free trial. After expiry the answer is
    // 402 with an upgrade hint, not a fresh window.
    const existingEnt = await deps.entitlement.getByTenant(tenant.id);
    if (existingEnt) {
      const entNow = nowIso;
      if (
        existingEnt.status === "expired" ||
        existingEnt.status === "canceled" ||
        entNow >= existingEnt.graceUntil
      ) {
        return c.json(
          {
            error: "trial_expired",
            message:
              "the self-serve trial for this domain has ended — upgrade to a paid plan to keep the site connected",
            valid_until: existingEnt.validUntil,
          },
          402,
        );
      }
    } else {
      await assignPlan(
        { entitlements: deps.entitlement, events: deps.entitlementEvents },
        {
          tenantId: tenant.id,
          planCode: SELFSERVE_PLAN,
          tenantSiteIds: [site.id],
          now: nowIso,
          actor: { principal: "system", id: "selfserve-register" },
        },
      );
    }

    // Q53 — re-registration rotates the newest active key (recovery path);
    // first registration mints fresh.
    const keys = await stores.siteKeys.forSite(site.id);
    const active = keys
      .filter((k) => k.status === "active")
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    let rotated = false;
    const minted =
      active.length > 0
        ? ((rotated = true), await registry.rotateSiteKey(active[0].id))
        : await registry.mintSiteKey(site.id);

    // Key expiry rides the trial window (fixed), never now+30d on
    // rotation — same anti-extension discipline as the plan itself.
    const ent = existingEnt ?? (await deps.entitlement.getByTenant(tenant.id));
    const expiresAt = ent?.validUntil ?? null;

    return c.json({
      site_id: site.id,
      site_key: minted.plaintext,
      plan: SELFSERVE_PLAN,
      expires_at: expiresAt,
      rotated,
      probe_scheme: probe.scheme,
    });
  });
}
