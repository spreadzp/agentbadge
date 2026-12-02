// EPIC-262 (SLICE-262-41): browser-bridge verification — stateless
// HMAC-signed tokens + the onboard page. Anti-bot-blanketed hosts
// (SiteGround default-on) answer every datacenter-IP fetch with a
// captcha interstitial, so server→site probes can never pass there.
// The one network position anti-bot never blocks is the site admin's
// own browser: the onboard page makes IT read the nonce endpoint
// cross-origin and post the observation back. Nonce match against the
// signed binding is proof-equivalent to the probe.
import { createHmac } from "node:crypto";
import { assignPlan } from "../../lib/intel/entitlement";
import type { IntelRouteDeps } from "./index";

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VERIFY_TTL_MS = 15 * 60 * 1000;

export const tenantSlugFor = (domain: string) =>
  `ss-${domain.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 60);
export const SELFSERVE_PLAN = "trial";
export const baseUrl = () =>
  (process.env.BASE_URL || "https://agentbadge.xyz").replace(/\/+$/, "");

const verifySecret = () =>
  process.env.SELFSERVE_SIGNING_SECRET ?? "dev-only-selfserve-secret";

export function signVerifyToken(
  domain: string,
  nonce: string,
  nowMs: number,
): string {
  const exp = nowMs + VERIFY_TTL_MS;
  const payload = `${domain}.${nonce}.${exp}`;
  const sig = createHmac("sha256", verifySecret())
    .update(payload)
    .digest("base64url");
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${sig}`;
}

export function checkVerifyToken(
  token: string,
  nowMs: number,
): { domain: string; nonce: string } | null {
  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let payload: string;
  try {
    payload = Buffer.from(payloadB64, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const expect = createHmac("sha256", verifySecret())
    .update(payload)
    .digest("base64url");
  if (expect !== sig) return null;
  const parts = payload.split(".");
  if (parts.length < 3) return null;
  const exp = Number(parts[parts.length - 1]);
  const nonce = parts[parts.length - 2];
  const domain = parts.slice(0, -2).join(".");
  if (!Number.isFinite(exp) || nowMs >= exp) return null;
  if (!DOMAIN_RE.test(domain) || !NONCE_RE.test(nonce)) return null;
  return { domain, nonce };
}

export function onboardPage(bt: string, domain: string): string {
  const esc = domain.replace(/[^a-z0-9.-]/g, "");
  return `<!doctype html><html><head><meta charset="utf-8"><title>AgentBadge — verify ${esc}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 16px;color:#1a1a2e}
.card{border:1px solid #d7d7e3;border-radius:12px;padding:24px;margin-top:16px}
code{background:#f2f2f8;padding:2px 6px;border-radius:4px;word-break:break-all}
.keybox{font-family:ui-monospace,monospace;background:#f6f8f4;border:1px solid #b8d8a8;border-radius:8px;padding:12px;word-break:break-all;user-select:all}
button{background:#4338ca;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:15px;cursor:pointer}
.err{color:#b3261e}.ok{color:#1e7b34}</style></head><body>
<h1>Verify site control</h1>
<div class="card"><p>AgentBadge is confirming that <code>${esc}</code> exposes the one-time registration nonce. This check runs in <b>your browser</b> because some hosts block server-side verification.</p>
<p id="st">Checking…</p><div id="out"></div></div>
<script>
const BT=${JSON.stringify(bt)},D=${JSON.stringify(esc)};
const st=document.getElementById('st'),out=document.getElementById('out');
(async()=>{
let nonce=null;
try{const r=await fetch('https://'+D+'/wp-json/agentbadge/v1/nonce',{credentials:'omit'});
 if(r.status===200){const j=await r.json();nonce=j.nonce}}catch(e){}
if(!nonce){st.className='err';st.textContent='Could not read the nonce endpoint on '+D+'. Is the plugin active? Close this tab and click Connect in wp-admin again.';return}
st.textContent='Nonce found — confirming…';
try{const r=await fetch('/api/intel/selfserve/confirm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bt:BT,nonce})});
const j=await r.json();
if(r.status===200&&j.site_key){st.className='ok';st.textContent='Verified — your site key is ready. Copy it into the plugin Cloud tab and click Connect site.';
out.innerHTML='<div class="keybox">'+j.site_key+'</div><p style="margin-top:12px">Site: <code>'+j.site_id+'</code> · plan: '+j.plan+(j.expires_at?' · trial until '+j.expires_at.slice(0,10):'')+'</p>'}
else{st.className='err';st.textContent='Verification failed: '+(j.message||j.error||'unknown')+(r.status===402?' — the trial for this domain has ended.':'')}}catch(e){st.className='err';st.textContent='Network error — try again.'}
})();
</script></body></html>`;
}

export async function issueSelfserveKey(
  deps: IntelRouteDeps,
  domain: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const nowIso = new Date().toISOString();
  // callers guard these before invoking — assert non-null once here
  const stores = deps.registryStores!;
  const registry = deps.registry!;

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
      return {
        status: 409,
        body: {
          error: "domain_bound_elsewhere",
          message:
            "this domain is registered under a different account — contact support to transfer",
        },
      };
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
  const existingEnt = await deps.entitlement!.getByTenant(tenant.id);
  if (existingEnt) {
    const entNow = nowIso;
    if (
      existingEnt.status === "expired" ||
      existingEnt.status === "canceled" ||
      entNow >= existingEnt.graceUntil
    ) {
      return {
        status: 402,
        body: {
          error: "trial_expired",
          message:
            "the self-serve trial for this domain has ended — upgrade to a paid plan to keep the site connected",
          valid_until: existingEnt.validUntil,
        },
      };
    }
  } else {
    await assignPlan(
      { entitlements: deps.entitlement!, events: deps.entitlementEvents! },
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
  // Key expiry rides the trial window (fixed), never now+30d on
  // rotation — same anti-extension discipline as the plan itself.
  // Computed before the mint so the key row carries it from birth.
  const ent = existingEnt ?? (await deps.entitlement!.getByTenant(tenant.id));
  const expiresAt = ent?.validUntil ?? null;

  let rotated = false;
  const minted =
    active.length > 0
      ? ((rotated = true),
        await registry.rotateSiteKey(active[0].id, { expiresAt }))
      : await registry.mintSiteKey(site.id, { expiresAt });

  return {
    status: 200,
    body: {
      site_id: site.id,
      site_key: minted.plaintext,
      plan: SELFSERVE_PLAN,
      expires_at: expiresAt,
      rotated,
    },
  };
}
