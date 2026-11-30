import { html } from "hono/html";

/**
 * Third-party verification / distribution badge row — each badge links to an
 * independently checkable listing (Success Ledger rule: a stranger must be
 * able to verify it without asking us). Extracted from footer.ts to keep
 * files under the token-limit hook.
 */
export function FooterBadges(): ReturnType<typeof html> {
  return html`<span class="mt-3 flex flex-wrap items-center justify-center gap-2">
        <a href="https://www.npmjs.com/package/@agentbadge/mcp" target="_blank" rel="noopener" title="@agentbadge/mcp on npm">
          <img src="https://img.shields.io/npm/v/@agentbadge/mcp?style=flat-square&label=npm&color=334155" alt="npm version" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://wordpress.org/plugins/agentbadge/" target="_blank" rel="noopener" title="AgentBadge on WordPress.org — official plugin directory">
          <img src="https://img.shields.io/wordpress/plugin/v/agentbadge?style=flat-square&label=wordpress.org&color=334155" alt="AgentBadge on WordPress.org" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://saasbrowser.com/en/saas/1618369/agentbadge" target="_blank" rel="noopener" title="Verified on SaaS Browser">
          <img src="https://files.saasbrowser.com/h05pfd6qctu4jsnymq6q06maaf2t" alt="Verified on SaaS Browser" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://hol.org/registry/plugins/agentbadge%2Fagentbadge-mcp" target="_blank" rel="noopener" title="Owner-verified on HOL Registry (trust 77)">
          <img src="https://img.shields.io/badge/HOL%20Registry-owner--verified%20%C2%B7%20trust%2077-334155?style=flat-square" alt="HOL Registry: owner-verified, trust 77" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://mcprush.com/spreadzp/agentbadge-mcp" target="_blank" rel="noopener" title="mcprush grade A, trust 95/100">
          <img src="https://img.shields.io/badge/mcprush-A%20%C2%B7%2095%2F100-334155?style=flat-square" alt="mcprush grade A, trust 95/100" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://viberank.dev/apps/AgentBadge" target="_blank" rel="noopener" title="AgentBadge on VibeRank — community leaderboard">
          <img src="https://viberank.dev/badge?app=AgentBadge&amp;theme=dark" alt="AgentBadge on VibeRank" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://builtbyindies.com/products/agentbadge?utm_source=badge&amp;utm_medium=embed&amp;utm_campaign=live" target="_blank" rel="noopener" title="AgentBadge on BuiltByIndies — weekly launch board">
          <img src="https://builtbyindies.com/badge/b59b8330-ffab-4447-b2ba-64e4b42ad847.svg" alt="BuiltByIndies" height="60" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://foundrlist.com/product/agentbadge?utm_source=badge&amp;utm_medium=embed" target="_blank" rel="noopener" title="AgentBadge on FoundrList — launch board">
          <img src="https://foundrlist.com/api/badge/agentbadge" alt="Featured on FoundrList" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="https://serverdex.io/server/io-github-spreadzp-agentbadge?utm_source=badge" target="_blank" rel="noopener" title="AgentBadge on Serverdex — MCP directory, Grade A">
          <img src="https://serverdex.io/brand/badge.svg" alt="AgentBadge — listed on Serverdex" width="123" height="40" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
        <a href="/.well-known/x402-payto.json" target="_blank" rel="noopener" title="x402 payout proof: payTo wallet signs EIP-191; DNS TXT _x402-payto.agentbadge.xyz">
          <img src="https://img.shields.io/badge/x402%20payto-proof%20signed-334155?style=flat-square" alt="x402 payout proof signed" loading="lazy" decoding="async" class="h-5 w-auto" />
        </a>
      </span>`;
}
