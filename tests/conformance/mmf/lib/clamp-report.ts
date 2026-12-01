/**
 * EPIC-263-3: draft v0.5-clamp run report — deterministic markdown,
 * same metric-separation discipline as report-gen.ts (K-track and
 * KD-track counted separately, never a single "21/21").
 */
import type { VectorResult } from "./result";
import { DRAFT_CORPUS_VERSION } from "./result";
import {
  summarizeMetric,
  type MetricSummary,
} from "./report-gen";

const STATUSES = [
  "PASS",
  "DIVERGENCE-BUG",
  "DIVERGENCE-MODEL",
  "NOT_MAPPABLE",
  "GATE_EXCEPTION",
  "HARNESS_ERROR",
] as const;
const EQUIVS = ["Exact", "Partial", "None"] as const;

const fmt = (r: Record<string, number>, keys: readonly string[]) =>
  keys
    .filter((s) => r[s])
    .map((s) => `${s} ${r[s]}`)
    .join(" · ");

export function renderClampReport(
  core: VectorResult[],
  delegation: VectorResult[],
  manifest: { commit_sha: string; fetched_at: string; files: Record<string, string> },
  extras?: { label: string; results: VectorResult[] }[],
): string {
  const s: Record<string, MetricSummary> = {
    "clamp-core (K)": summarizeMetric(core),
    "clamp-delegation (KD)": summarizeMetric(delegation),
    ...(extras ?? []).reduce(
      (acc, e) => ({ ...acc, [e.label]: summarizeMetric(e.results) }),
      {} as Record<string, MetricSummary>,
    ),
  };
  const row = (name: string) =>
    `| ${name} | ${s[name].n} | ${fmt(s[name].by_status, STATUSES)} | ${fmt(s[name].by_equivalence, EQUIVS)} |`;
  const names = [
    "clamp-core (K)",
    "clamp-delegation (KD)",
    ...(extras ?? []).map((e) => e.label),
  ];
  const all = [...core, ...delegation, ...(extras ?? []).flatMap((e) => e.results)];
  const nm = all.filter((v) => v.result === "NOT_MAPPABLE");
  const nmLines = nm
    .map(
      (v) =>
        `- **${v.vector_id}** — ${v.notes ?? "mechanism absent"}`,
    )
    .join("\n");
  return `# MMF v0.5-clamp DRAFT — conformance run (EPIC-263)

Corpus: Mandata MMF **${DRAFT_CORPUS_VERSION}** — pin commit
\`${manifest.commit_sha}\` (branch draft/v0.5-clamp), fetched
${manifest.fetched_at}. sha256 per file in MANIFEST.json + results
corpus_sha256 fields. Re-run of the frozen a91b7f4 corpus after
upstream moved (moxclaw mutation pass → hash-layer fixes + corpus
growth); prior-pin results preserved in results/clamp.json.

Third implementation overall, first written against the spec rather
than alongside it. Same discipline as the v0.4.24 run: *we test the
implementation we actually have* — nothing was emulated to conform.

## Metrics (separate per decision)

| Metric | n | Status | Equivalence |
|---|---|---|---|
${names.map(row).join("\n")}

## NOT_MAPPABLE (mechanism absent — honest non-coverage)

${nmLines}

## Notes

- Shape 2: allowed+clamped decisions carry check=CAP_EXCEEDED (the
  bound that adjusted the amount); WITHIN stays for unadjusted allows.
- K11 velocity counts the clamped authorization as one issued auth —
  passes via maxTxPerHour (Partial window equivalence).
- KC01 pins the \`clamp:true\` bounds_hash encoding (§2): our canonical
  bounds serializer appends \`4:true\` after budget_window_days —
  byte-exact bounds_payload_hex + bounds_hash + Ed25519 signature.
- KE01–KE03 are upstream-produced §6 goldens: our canonicalizer
  recomputes payloads/hashes from THEIR records — two independent
  serializers agreeing on identical inputs is the check §6 exists for.
  Our own generated goldens stay in draft-v05-clamp/
  golden-evidence-clamped.json as provenance.
- Base-corpus files vendored at the same ref (branch state only):
  delegation.json carries D19 (leaf-only-velocity gap), evidence.json
  the regenerated E03 (REJECTED → CLAIM:STATUS + empty status per
  §5.6). The published v0.4.24 corpus stays pinned to the tag.
- Old corpus results untouched: this run writes
  results/clamp-${manifest.commit_sha}.json only (separate file,
  separate corpus_version).

*Machine-readable: results/clamp-${manifest.commit_sha}.json.*
`;
}
