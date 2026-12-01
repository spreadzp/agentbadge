# MMF v0.5-clamp DRAFT — conformance run (EPIC-263)

Corpus: Mandata MMF **mmf-v0.5-draft** — pin commit
`2169f33` (branch draft/v0.5-clamp), fetched
2026-12-01T09:50:57Z. sha256 per file in MANIFEST.json + results
corpus_sha256 fields. Re-run of the frozen a91b7f4 corpus after
upstream moved (moxclaw mutation pass → hash-layer fixes + corpus
growth); prior-pin results preserved in results/clamp.json.

Third implementation overall, first written against the spec rather
than alongside it. Same discipline as the v0.4.24 run: *we test the
implementation we actually have* — nothing was emulated to conform.

## Metrics (separate per decision)

| Metric | n | Status | Equivalence |
|---|---|---|---|
| clamp-core (K) | 20 | PASS 9 · NOT_MAPPABLE 11 | None 20 |
| clamp-delegation (KD) | 6 | PASS 4 · NOT_MAPPABLE 2 | None 6 |
| credential (KC) | 1 | PASS 1 | None 1 |
| evidence (KE) | 3 | PASS 3 | None 3 |
| base delegation (D) | 19 | PASS 5 · DIVERGENCE-MODEL 13 · NOT_MAPPABLE 1 | None 19 |
| base evidence (E) | 3 | PASS 3 | None 3 |

## NOT_MAPPABLE (mechanism absent — honest non-coverage)

- **K06** — check PAYEE has no prod mechanism
- **K07** — check CURRENCY has no prod mechanism
- **K09** — check EXPIRED has no prod mechanism
- **K12** — draft total_budget carries no budget_window_days — unwindowed budget has no prod mechanism
- **K13** — draft total_budget carries no budget_window_days — unwindowed budget has no prod mechanism
- **K14** — stored-decision replay — no decision-store in prod (tx_id is correlation-only)
- **K15** — check TX_CONFLICT has no prod mechanism
- **K16** — claim binds the effective amount: claiming the requested amount fails as CLAIM:BINDING, claiming the effective amount succeeds
- **K17** — stored-decision replay — no decision-store in prod (tx_id is correlation-only)
- **K18** — a settled clamped spend still counts at the effective amount
- **K19** — draft total_budget carries no budget_window_days — unwindowed budget has no prod mechanism
- **KD05** — clamped spends are charged to every ancestor: the parent's budget stops the child
- **KD06** — two children, clamped spends fill the parent budget, but not the budget of either child
- **D18** — parent window 1 day, child window 2 days (valid): a settled transaction that has aged out of the parent window still counts for the child and denies; an unresol

## Notes

- Shape 2: allowed+clamped decisions carry check=CAP_EXCEEDED (the
  bound that adjusted the amount); WITHIN stays for unadjusted allows.
- K11 velocity counts the clamped authorization as one issued auth —
  passes via maxTxPerHour (Partial window equivalence).
- KC01 pins the `clamp:true` bounds_hash encoding (§2): our canonical
  bounds serializer appends `4:true` after budget_window_days —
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
  results/clamp-2169f33.json only (separate file,
  separate corpus_version).

*Machine-readable: results/clamp-2169f33.json.*
