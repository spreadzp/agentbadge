// EPIC-262 (SLICE-262-38): self-serve registration — nonce-probe proof
// of installation control mints/rotates a trial site_key under a
// per-domain tenant. Covers: happy path, probe failures, rotation with
// fixed trial window (no free renewal), rate limits, expired trial.
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import {
  createMemoryIntelRegistry,
  createIntelRegistryService,
  type IntelRegistryStores,
  type IntelRegistryService,
} from "../../src/server/lib/intel/registry";
import {
  createMemoryEntitlementStore,
  createMemoryEntitlementEventStore,
  type IntelEntitlementStore,
} from "../../src/server/lib/intel/entitlement";
import { createIntelApiRoutes } from "../../src/server/routes/intel";
import { resolveIntelSigningKey } from "../../src/server/lib/intel/keys";
import type { IntelEnvConfig } from "../../src/config/env";
import {
  resetSelfserveRateLimits,
  type NonceProbe,
} from "../../src/server/routes/intel/selfserve";

const key = resolveIntelSigningKey({
  enabled: true,
  keyId: "intel-test",
  signingPrivateKey: Buffer.alloc(32, 7).toString("base64"),
  evidenceRetentionDays: 0,
} as IntelEnvConfig)!;

const NONCE = "testnonce0123456789abcdef";
const DOMAIN = "vietnam-dev.example.com";

let stores: IntelRegistryStores;
let registry: IntelRegistryService;
let entitlements: IntelEntitlementStore;
let app: Hono;
let probeHolder: { probe: NonceProbe };

const okProbe = (nonce = NONCE): NonceProbe => async () => ({
  ok: true,
  scheme: "https",
  nonce,
});

beforeEach(async () => {
  resetSelfserveRateLimits();
  stores = createMemoryIntelRegistry();
  registry = createIntelRegistryService(stores);
  entitlements = createMemoryEntitlementStore();
  probeHolder = { probe: okProbe() };
  app = new Hono();
  app.route(
    "/api/intel",
    createIntelApiRoutes({
      key,
      registry,
      registryStores: stores,
      entitlement: entitlements,
      entitlementEvents: createMemoryEntitlementEventStore(),
      nonceProbe: (d) => probeHolder.probe(d),
    }),
  );
});

const register = (body: Record<string, unknown>, ip = "1.2.3.4") =>
  app.request("/api/intel/selfserve/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });

describe("self-serve register", () => {
  it("mints a trial key on nonce proof — the key authenticates", async () => {
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.site_id).toMatch(/^site_/);
    expect(body.site_key).toMatch(/^absk_/);
    expect(body.plan).toBe("trial");
    expect(body.rotated).toBe(false);
    expect(body.probe_scheme).toBe("https");
    expect(body.expires_at).toBeTruthy();

    // the minted key authenticates against the registry
    const auth = await registry.authenticateSiteKey(body.site_key);
    expect(auth?.site_id).toBe(body.site_id);

    // tenant per domain, trial assigned with 30d window
    const tenant = await stores.tenants.bySlug(
      `ss-${DOMAIN.replace(/[^a-z0-9]+/g, "-")}`,
    );
    expect(tenant).toBeTruthy();
    const ent = await entitlements.getByTenant(tenant!.id);
    expect(ent?.plan).toBe("trial");
    expect(ent?.coveredSiteIds).toContain(body.site_id);
    expect(body.expires_at).toBe(ent?.validUntil);
  });

  it("rejects nonce mismatch — control not proven", async () => {
    probeHolder.probe = okProbe("differentnonce000000000");
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("nonce_mismatch");
  });

  it("rejects when the probe cannot read the endpoint", async () => {
    probeHolder.probe = async () => ({
      ok: false,
      scheme: null,
      nonce: null,
      error: "probe_unreachable:timeout",
    });
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("probe_failed");
  });

  it("validates domain and nonce shape", async () => {
    expect((await register({ domain: "not a domain!!", nonce: NONCE })).status).toBe(400);
    expect((await register({ domain: DOMAIN, nonce: "short" })).status).toBe(400);
    expect((await register({ domain: DOMAIN })).status).toBe(400);
  });

  it("re-registration rotates the key and never extends the trial window", async () => {
    const first = await (await register({ domain: DOMAIN, nonce: NONCE })).json();
    const secondRes = await register({ domain: DOMAIN, nonce: NONCE });
    expect(secondRes.status).toBe(200);
    const second = await secondRes.json();
    expect(second.rotated).toBe(true);
    expect(second.site_id).toBe(first.site_id);
    expect(second.site_key).not.toBe(first.site_key);
    expect(second.expires_at).toBe(first.expires_at); // fixed window

    // old key revoked, new key authenticates
    expect(await registry.authenticateSiteKey(first.site_key)).toBeNull();
    expect((await registry.authenticateSiteKey(second.site_key))?.site_id).toBe(first.site_id);
  });

  it("key row carries expiresAt = trial window end from birth", async () => {
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    expect(res.status).toBe(200);
    const body = await res.json();
    const keys = await stores.siteKeys.forSite(body.site_id);
    expect(keys).toHaveLength(1);
    expect(keys[0].expiresAt).toBe(body.expires_at);
    expect(keys[0].lastUsedAt).toBeNull();
  });

  it("expired key fails authentication even when status is active", async () => {
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    const body = await res.json();
    const [key] = await stores.siteKeys.forSite(body.site_id);
    // key auth works while inside the window…
    expect(await registry.authenticateSiteKey(body.site_key)).not.toBeNull();
    // …and dies once expiresAt passes, without any revocation write
    await stores.siteKeys.update({
      ...key,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(await registry.authenticateSiteKey(body.site_key)).toBeNull();
  });

  it("successful authentication stamps lastUsedAt", async () => {
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    const body = await res.json();
    await registry.authenticateSiteKey(body.site_key);
    // stamp is fire-and-forget — give the void promise a microtask turn
    await new Promise((r) => setImmediate(r));
    const [key] = await stores.siteKeys.forSite(body.site_id);
    expect(key.lastUsedAt).not.toBeNull();
    expect(Date.parse(key.lastUsedAt!)).toBeGreaterThan(Date.parse(key.createdAt) - 1);
  });

  it("rate-limits per-domain rotations (3/day)", async () => {
    await register({ domain: DOMAIN, nonce: NONCE });
    await register({ domain: DOMAIN, nonce: NONCE });
    await register({ domain: DOMAIN, nonce: NONCE });
    const fourth = await register({ domain: DOMAIN, nonce: NONCE });
    expect(fourth.status).toBe(429);
  });

  it("rate-limits per-IP across domains (10/day)", async () => {
    for (let i = 0; i < 10; i++) {
      const r = await register({ domain: `site${i}.example.com`, nonce: NONCE });
      expect(r.status).toBe(200);
    }
    const eleventh = await register({ domain: "site10.example.com", nonce: NONCE });
    expect(eleventh.status).toBe(429);
  });

  it("answers 402 once the trial window is over", async () => {
    const first = await (await register({ domain: DOMAIN, nonce: NONCE })).json();
    const tenant = await stores.tenants.bySlug(
      `ss-${DOMAIN.replace(/[^a-z0-9]+/g, "-")}`,
    );
    const ent = await entitlements.getByTenant(tenant!.id);
    // force the entitlement into the past — expired window
    await entitlements.upsert({
      ...ent!,
      status: "expired",
      validUntil: "2020-01-01T00:00:00.000Z",
      graceUntil: "2020-01-08T00:00:00.000Z",
    });
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    expect(res.status).toBe(402);
    expect((await res.json()).error).toBe("trial_expired");
    expect(first.site_id).toBeTruthy();
  });
});

describe("browser-bridge verify (SLICE-262-41)", () => {
  const failProbe: NonceProbe = async () => ({
    ok: false,
    scheme: null,
    nonce: null,
    error: "probe_status_202",
  });

  const extractBt = (url: string) =>
    new URL(url, "https://agentbadge.xyz").searchParams.get("bt") ?? "";

  it("probe failure returns a signed browser_verify_url", async () => {
    probeHolder.probe = failProbe;
    const res = await register({ domain: DOMAIN, nonce: NONCE });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error).toBe("probe_failed");
    expect(body.browser_verify_url).toContain("/api/intel/onboard?bt=");
  });

  it("confirm with the observed nonce mints the key — same proof as probe", async () => {
    probeHolder.probe = failProbe;
    const reg = await register({ domain: DOMAIN, nonce: NONCE });
    const { browser_verify_url } = await reg.json();
    const bt = extractBt(browser_verify_url);
    expect(bt.length).toBeGreaterThan(20);

    const confirm = await app.request("/api/intel/selfserve/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bt, nonce: NONCE }),
    });
    expect(confirm.status).toBe(200);
    const body = await confirm.json();
    expect(body.site_key).toMatch(/^absk_/);
    expect(body.plan).toBe("trial");
  });

  it("confirm rejects a wrong observed nonce", async () => {
    probeHolder.probe = failProbe;
    const reg = await register({ domain: DOMAIN, nonce: NONCE });
    const { browser_verify_url } = await reg.json();
    const confirm = await app.request("/api/intel/selfserve/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bt: extractBt(browser_verify_url),
        nonce: "evilnonce000000000000",
      }),
    });
    expect(confirm.status).toBe(403);
    expect((await confirm.json()).error).toBe("nonce_mismatch");
  });

  it("confirm rejects a tampered token", async () => {
    probeHolder.probe = failProbe;
    const reg = await register({ domain: DOMAIN, nonce: NONCE });
    const { browser_verify_url } = await reg.json();
    const bt = extractBt(browser_verify_url);
    const tampered = bt.slice(0, -4) + (bt.endsWith("AAAA") ? "BBBB" : "AAAA");
    const confirm = await app.request("/api/intel/selfserve/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bt: tampered, nonce: NONCE }),
    });
    expect(confirm.status).toBe(403);
    expect((await confirm.json()).error).toBe("token_invalid");
  });

  it("onboard page renders for a valid token and 410s for garbage", async () => {
    probeHolder.probe = failProbe;
    const reg = await register({ domain: DOMAIN, nonce: NONCE });
    const { browser_verify_url } = await reg.json();
    const page = await app.request(
      `/api/intel/onboard?bt=${extractBt(browser_verify_url)}`,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(DOMAIN);
    expect(html).toContain("/api/intel/selfserve/confirm");

    const bad = await app.request("/api/intel/onboard?bt=garbage.sig");
    expect(bad.status).toBe(410);
  });
});
