import type { BlogArticle } from "../../blog-data";
import { arcC73ExplorerShellContent } from "./arc-c73-explorer-shell.content";

export const article: BlogArticle = {
  slug: "arc-c73-explorer-shell",
  title:
    "The UI That Can't Fake 'Live' - We Built an Explorer Whose Honesty Is an Invariant, Then Audited It Into Telling the Truth",
  description:
    "EPIC-268 Explorer Shell & Map Runtime, live against the production API: a read-only Next.js surface where worlds mount versioned map packages, code-registered adapters build canonical scene models, and a bounded proxy is the only door to upstream data. Honesty is enforced, not promised - trust axes recompute from real entities every poll (UNKNOWN/MIXED are first-class states), fixture marking is adapter-derived, refusal is a screen. The adversarial review found 3 highs in the honesty layer itself; the 55-check owner script caught a build-time error baked into a static page; and the article's own screenshots caught the canvas silently empty for every visitor. 5 lies, 5 invariants, 0 fails.",
  author: "AgentBadge Team",
  authorRole: "Agency for the Agentic Web",
  date: "2026-11-30",
  dateModified: "2026-11-30",
  tags: [
    "explorer-shell",
    "map-runtime",
    "presentation-runtime",
    "honest-ui",
    "nextjs",
    "epic-268",
  ],
  readingTime: "7 min",
  shortAnswer:
    "The explorer shell is live against our production API - a read-only Next.js surface where worlds mount map packages, trusted adapters turn them into scene models, and a bounded proxy is the only door to upstream data. The interesting part is what the UI is forbidden to do: the trust banner is mounted outside package content and recomputes its axes from real data on every poll, 'I don't know' is a first-class state (UNKNOWN, MIXED, unspecified, dimmed-fallback), and fixture data carries a permanent REFERENCE strip it cannot remove. An adversarial review found three places where our honesty machinery was itself lying - we fixed all three - and then our own verification script caught the framework caching a dead error screen into a 'live' page forever. 55 HTTP checks, 0 failures, real screenshots inside.",
  heroImage: "/images/blog/arc-c73-explorer-shell-hero.webp",
  ogImage: "/images/blog/arc-c73-explorer-shell-og.jpeg",
  status: "LIVE",
  technologies: [
    "TypeScript",
    "Next.js",
    "React",
    "PixiJS",
    "Zod",
    "Bun",
    "Vitest",
  ],
  entities: [
    "explorer-shell",
    "map-package",
    "map-adapter",
    "scene-model",
    "trust-banner",
    "bounded-proxy",
    "epic-268",
  ],
  concepts: [
    "honesty-as-invariant",
    "unknown-is-a-state",
    "mount-not-render",
    "adapter-derived-marking",
    "dim-not-hide",
    "refusal-is-a-screen",
    "text-alternative-is-primary",
  ],
  topics: [
    "verifiable-compute",
    "trust",
    "frontend-architecture",
    "data-visualization",
    "arc",
  ],
  capabilities: [
    "verify-epic-268",
    "explorer-mount-pipeline",
    "trusted-adapter-registry",
    "deterministic-replay",
  ],
  externalLinks: [],
  content: arcC73ExplorerShellContent,
};
