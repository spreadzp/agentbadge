// EPIC-262 follow-up — self-serve monitoring endpoint. Self-serve
// tenants are per-domain (ss-<domain>), so the portfolio view (scoped
// to the operator's own tenant) can never surface them; this endpoint
// is the ops attention surface: whose trial expires when, and which
// keys actually get used. Cross-tenant by nature → same support-admin
// gate as /support. Read-only.
import type { Hono } from "hono";
import { INTEL_KEY_MISSING } from ".";
import type { IntelRouteDeps } from ".";

export function registerSelfserveMonitorRoute(
  app: Hono,
  deps: IntelRouteDeps,
): void {
  app.get("/selfserve", async (c) => {
    const op = c.get("intelOperator");
    if (op.role === "viewer") return c.json({ error: "role_denied" }, 403);
    if (!(deps.supportAdminTenantIds ?? []).includes(op.tenant_id))
      return c.json({ error: "support_admin_only" }, 403);
    if (!deps.registryStores || !deps.entitlement)
      return c.json(INTEL_KEY_MISSING, 503);
    const stores = deps.registryStores;
    const tenants = await stores.tenants.list({ slugPrefix: "ss-" });
    const nowMs = Date.now();
    const rows = [];
    for (const t of tenants) {
      const ent = await deps.entitlement.getByTenant(t.id);
      const customers = await stores.customers.forTenant(t.id);
      const sites = [];
      for (const cu of customers) {
        for (const site of await stores.sites.forCustomer(cu.id)) {
          const keys = (await stores.siteKeys.forSite(site.id)).map((k) => ({
            prefix: k.keyPrefix,
            status: k.status,
            expiresAt: k.expiresAt,
            lastUsedAt: k.lastUsedAt,
            createdAt: k.createdAt,
          }));
          const doms = await stores.domains.forSite(site.id);
          sites.push({
            site_id: site.id,
            domains: doms.map((d) => d.hostname),
            keys,
          });
        }
      }
      rows.push({
        tenant: t.slug,
        plan: ent?.plan ?? null,
        entitlement_status: ent?.status ?? null,
        valid_until: ent?.validUntil ?? null,
        trial_days_left: ent
          ? Math.round((Date.parse(ent.validUntil) - nowMs) / 86400000)
          : null,
        sites,
      });
    }
    return c.json({ generated_at: new Date().toISOString(), tenants: rows });
  });
}
