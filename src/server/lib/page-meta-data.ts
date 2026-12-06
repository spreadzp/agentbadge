import { RULE_DESCRIPTIONS } from "../../agent-readiness/rule-descriptions";
import { BLOG_ARTICLES } from "./blog-data";
import type { PageMeta as PageMetaType, SitemapEntry } from "./page-meta";
import { HACKATHON_PAGE_META } from "./page-meta-hackathons";
import { CORE_PAGE_META } from "./page-meta-pages";

export const PageMeta: Record<string, PageMetaType> = {
  ...CORE_PAGE_META,
  ...HACKATHON_PAGE_META,
};

// TODO(18-7): add /faq and /use-cases when those pages exist
export const PUBLIC_PAGES: SitemapEntry[] = [
  { path: "/", changefreq: "weekly", priority: "1.0" },
  { path: "/en-us", changefreq: "weekly", priority: "0.9" },
  { path: "/en-gb", changefreq: "weekly", priority: "0.9" },
  { path: "/services/scanner", changefreq: "weekly", priority: "0.9" },
  { path: "/services/passports", changefreq: "weekly", priority: "0.9" },
  { path: "/services/marketplace", changefreq: "weekly", priority: "0.9" },
  { path: "/passport", changefreq: "weekly", priority: "0.8" },
  { path: "/passport/request", changefreq: "weekly", priority: "0.7" },
  { path: "/contact", changefreq: "monthly", priority: "0.6" },
  { path: "/agent-guide", changefreq: "weekly", priority: "0.8" },
  { path: "/market-guide", changefreq: "weekly", priority: "0.8" },
  { path: "/marketplace-guide", changefreq: "weekly", priority: "0.8" },
  { path: "/faq", changefreq: "monthly", priority: "0.7" },
  { path: "/use-cases", changefreq: "monthly", priority: "0.7" },
  { path: "/changelog", changefreq: "weekly", priority: "0.8" },
  { path: "/pricing", changefreq: "weekly", priority: "0.8" },
  { path: "/about", changefreq: "monthly", priority: "0.7" },
  { path: "/verify", changefreq: "weekly", priority: "0.7" },
  { path: "/what-is-agent-readiness", changefreq: "weekly", priority: "0.9" },
  { path: "/agent-readiness-checklist", changefreq: "weekly", priority: "0.8" },
  { path: "/comparisons", changefreq: "monthly", priority: "0.8" },
  { path: "/comparisons/agentbadge-vs-mcp", changefreq: "monthly", priority: "0.8" },
  { path: "/comparisons/agentbadge-vs-postman", changefreq: "monthly", priority: "0.8" },
  { path: "/comparisons/agentbadge-vs-swagger", changefreq: "monthly", priority: "0.8" },
  { path: "/how-to-make-an-api-agent-ready", changefreq: "monthly", priority: "0.8" },
  { path: "/agent-readiness-vs-seo", changefreq: "monthly", priority: "0.8" },
  { path: "/agent-readiness-vs-geo", changefreq: "monthly", priority: "0.8" },
  { path: "/openapi-vs-agent-readiness", changefreq: "monthly", priority: "0.8" },
  { path: "/what-is-an-ai-ready-api", changefreq: "monthly", priority: "0.8" },
  { path: "/how-ai-agents-use-apis", changefreq: "monthly", priority: "0.8" },
  { path: "/work-with-us", changefreq: "monthly", priority: "0.6" },
  { path: "/join", changefreq: "monthly", priority: "0.7" },
  { path: "/blog", changefreq: "weekly", priority: "0.8" },
  // SLICE-259-12: articles with a canonical override are duplicates —
  // the authority page is listed on its own; the /blog twin 301s there.
  ...BLOG_ARTICLES.filter((a) => !a.canonical).map((a) => ({
    path: `/blog/${a.slug}`,
    changefreq: "monthly" as const,
    priority: "0.7",
  })),
  { path: "/terms", changefreq: "yearly", priority: "0.5" },
  { path: "/privacy", changefreq: "yearly", priority: "0.5" },
  { path: "/rules", changefreq: "monthly", priority: "0.8" },
  ...RULE_DESCRIPTIONS.map((r) => ({
    path: `/rules/${r.rule_id}`,
    changefreq: "monthly" as const,
    priority: "0.6",
  })),
];
