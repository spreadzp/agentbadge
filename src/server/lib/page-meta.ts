import { PUBLIC_STATS } from "./public-stats";

export { PageMeta, PUBLIC_PAGES } from "./page-meta-data";

export interface PageMeta {
  title: string;
  description: string;
  path: string;
  // SLICE-218-5 (D-218-6): canonical override for consolidated pages.
  // When set, <link rel="canonical"> points here while path/og:url/markdown
  // alternates stay on the page's own URL.
  canonical?: string;
  ogImage?: string;
  ogType?: string;
  articleAuthor?: string;
  articlePublishedTime?: string;
  articleModifiedTime?: string;
  ogImageAlt?: string;
  markdownUrl?: string;
  jsonUrl?: string;
  rssUrl?: string;
  prevRel?: string;
  nextRel?: string;
  // SLICE-234-25: hreflang alternates — paths (layout prefixes BASE_URL).
  // Always include an x-default entry pointing at the fallback page.
  alternates?: ReadonlyArray<{ hreflang: string; href: string }>;
  // og:locale override (default en_US in layouts).
  ogLocale?: string;
}

export const SITE_NAME = "AgentBadge";

/**
 * Centralized title composer — produces `${unique} | AgentBadge`.
 * Deduplicates brand if unique part already contains it.
 * Caps unique part at 60 chars to keep total ≤ 72.
 */
export function pageTitle(unique: string): string {
  if (!unique || unique.trim().length === 0) {
    return `${SITE_NAME} — Agency for the Agentic Web`;
  }
  // Strip existing brand suffixes and inline brand from the unique part
  const cleaned = unique
    .replace(/\s*[—|-]\s*AgentBadge\s*$/i, "")
    .replace(/\s*AgentBadge\s*$/i, "")
    .replace(/\s*—\s*AgentBadge\s*/gi, " ")
    .replace(/\s*AgentBadge\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[—\-–|:\s]+|[—\-–|:\s]+$/g, "");
  const truncated = cleaned.length > 57 ? cleaned.slice(0, 54) + "..." : cleaned;
  return `${truncated} | ${SITE_NAME}`;
}

/** `.md` mirror URL for a page path; the suffix goes before any query string. */
export function markdownAlternatePath(path: string | undefined): string {
  const [pathname, query] = (path ?? "/").split("?", 2);
  const base = pathname === "/" || pathname === "" ? "/index" : pathname;
  return `${base}.md${query ? `?${query}` : ""}`;
}

export const SITE_DESCRIPTION =
  `AgentBadge — scan your API or website with ${PUBLIC_STATS.rules}+ deterministic agent readiness checks. Get evidence-based scores, actionable fixes, and an AgentBadge readiness score.`;

export const BASE_URL =
  process.env.BASE_URL && process.env.BASE_URL.startsWith("http")
    ? process.env.BASE_URL
    : "https://agentbadge.xyz";

export interface SitemapEntry {
  path: string;
  changefreq: "daily" | "weekly" | "monthly" | "yearly";
  priority: string;
}
