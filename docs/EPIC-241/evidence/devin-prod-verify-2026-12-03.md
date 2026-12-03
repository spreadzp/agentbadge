# EPIC-241 cloud Devin verification report — 2026-12-03

Verifier: independent cloud Devin session `devin-0aa15e4a4e9247409a7da7344d1af992`
(model swe-2-1-medium), dispatched per `docs/EPICS/241-software-conformance/evidence/devin-dispatch-packet-241.txt`.
Target: `spreadzp/agentbadge@main` (456fd47e). No code changes, no secrets supplied.
Telegram forward: message_id=56 via devin-bridge notify.

**Overall verdict: PARTIAL** — items 1,3,4,5,6,7 PASS; item 2 PARTIAL (documented
local-only package); item 8 FAIL → finding F1 (Medium), remediated in SLICE-241-7
same day (see bottom).

Verbatim verifier report:


PRECONDITION: PASS. f4c4697d (241-3), 96710a4f (241-4), 456fd47e (fixture snapshot) are all ancestors of origin/main (git merge-base --is-ancestor); 456fd47e is the tip.
PATH NOTE: task paths said hackathon/server/docs/EPIC-241/... — actual layout is repo-root docs/EPIC-241/evidence/** and tests/process/software/** (no hackathon/ dir in this repo). Same commits, same content; path prefix in task description inaccurate, not a finding against evidence.

1. FIXTURE CORPUS ISOLATION: PASS
- docs/EPIC-241/evidence/fixture-corpus-snapshot manifest lists 16 JSON + README/SNAPSHOT-NOTE; on-disk match exact.
- Zero supply-chain/shipment/custody/batch/econ-events terms in corpus; synthetic:true markers present; all 4 actors fixture:software:* principals (committer/reviewer HUMAN, ci-system/release-issuer SERVICE).
- Byte-identity vs packages/process-contracts@fbe4ca9 NOT publicly verifiable (package local-only by design, documented — per task, not a finding); internal consistency verified instead.
- Strict digests: sha256(ci-report.content.json / ci-report-fail.content.json / release-manifest.content.json raw bytes) == documents' contentDigest == inputs' reportDigest/digest (all 3 true via repo strictDigestEvidence() and independently).

2. ADAPTER/CONFORMANCE REPRODUCIBILITY: PARTIAL
- Literal repro FAILS to load: `node node_modules/vitest/vitest.mjs run tests/process/software` → 4/4 suites error "Failed to load url ../../../../../packages/process-contracts/src/v1/*.ts"; `bun docs/EPIC-241/evidence/generate-software-conformance-report.mts` → "Cannot find module '.../packages/process-contracts/src/v1/actor-ref.ts'". Fixture snapshot alone is NOT sufficient: tests/generator also import package SOURCE (Zod schemas src/v1/*.ts, scripts/verify-vectors.ts) which exists nowhere public (not in repo history/branches, not on npm as @agentbadge/process-contracts). Local-only package is documented intent (SNAPSHOT-NOTE/README), so not a finding against evidence honesty — but the task's "copy snapshot then run" assumption is inaccurate.
- Equivalent independent run performed (agentbadge runtime @456fd47e + public JSON schemas from public/schemas/process/v1 via ajv + own DAG validator): green projections (commit/ci/review/release) and branch projections (ciFail/reviewReject) BYTE-MATCH committed software-adapter-green/branch-projections.json (canonical JSON); all SUPPORTED/zero issues; determinism rerun equal; unknown-committer → PARTIAL/ACTOR_UNRESOLVED. Conformance report criteria 1-7 (workflow-definition-valid … release-commitment-reproducible) reproduce status+evidence exactly; releaseCommitment summary matches. ALL fixture/projection/commitment objects validate against the public emitted JSON schemas.
- NOT publicly verifiable: criterion 8 reference-vectors-match (checked:51, failureCount:0) — packages/process-contracts/vectors/v1 is local-only; package Zod internals also unverifiable (public JSON schemas are emit:schema mirrors and agree on all fixture objects).
- software-conformance-report.json full-file byte-compare impossible locally (criterion 8 differs); criteria 1-7 canonical-equal; commitment/anchor/report cross-file consistency verified (report.commitmentArtifact == software-conformance-commitment.json; anchor hashes match).

3. NEGATIVE CASES: PASS
- Re-ran evaluateSoftwareNegativeCases myself (agentbadge runtime only, no package): regenerated software-negative-cases.json is BYTE-IDENTICAL to committed file.
- Codes distinct and correct: ci-fail→NO_ACCEPTING_VERDICT ("ci status fail does not satisfy release policy"), review-reject→TRANSITION_NOT_ALLOWED, release-evidence-mismatch→EVIDENCE_MISMATCH (forged release byte), unknown-committer→ACTOR_UNRESOLVED (projectionStatus PARTIAL, ACTOR_UNRESOLVED at author). All accepted:false, candidateCreated:false. Independently recomputed, not just read.

4. COMMITMENT/evidenceRoot/digest REPRODUCIBILITY: PASS
- Independent recomputation (canonicalize RFC8785 + viem keccak256 + node sha256 + ethers verifyTypedData — no agentbadge digest/signing code) from committed bytes:
  commitmentId 0x67ccdfe2d551b92d326d2132315953ceebf61d228a3ab3ff2045ec8b568a2c53 ✓ (sha256/JCS of {subjectAssetRef,fromState,toState,causationEventRefs})
  artifactHash 0xbd2c56640b1bdeb2b13c19796d0f7773f72f6b56620a39cca5a7048abcd16d10 ✓ (keccak256/JCS of artifact sans artifactHash, signature included)
  evidenceRoot 0xd3fa7e4f10256dddea06fdf55ef0eb3592efcd0dd55290cfa9bc39ca13abf492 ✓ (sha256 "agentbadge.evidence-root:"+JCS(sorted unique evidence hashes); review attestation digest = keccak256/JCS))
  policyHash 0xebb1eeae…f120e ✓ == policy-ref.release-gate.json.hash == sha256("agentbadge.policy:"+JCS(policy)); repo canonicalJson coincides with RFC8785 JCS on all commitment values.
- createCommitment ×2 (TEST_KEY 0x11…11, chain 1874) byte-identical artifact to committed software-conformance-commitment.json; EIP-712 signature recovers TEST_KEY address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A (message rebuilt independently from committed artifact).

5. ANCHOR HONESTY: PASS
- software-conformance-anchor.json: mode "mock-send-no-chain", blockNumber "0", anchorType "local", verification.chainRpcUsed:false, networkUsed:false. Regenerated anchor evidence byte-identical via real EPIC-237 anchor-outbox with mock send.
- Refined scan of all evidence: NO chain-write claims (no on-chain/explorer/testnet wording; only meta-denials). No fabricated chain claim found.

6. TX/MEMO REFS: PASS (vacuous)
- No Arc testnet/mainnet/explorer/external-URL/eip155 references anywhere in evidence. txHash 0x58f6b2ac… and memoId 0x745a0e69… exist only as local mock artifacts inside the explicitly-labeled local anchor. Nothing to verify on a public explorer; local-only by design — not a failure.

7. LEAK SCAN: PASS
- No private keys, mnemonics, seed phrases, x-sig values, or capability contents in fixtures/evidence. TEST_KEY (0x11…11) and signer address absent from evidence (only in public tests/process/hardening-fixtures.ts). Committed generators' own secret scans report zero hits; my grep hits are only the scan patterns themselves + review-doc meta-statements ("no private key material found"). Review signatures are declared-attestation fixtures — documented, not a finding.

8. REGRESSION HONESTY: FAIL (claim partially refuted)
- docs/EPICS/235/mvp-gate-report.md is NOT in git (unavailable — marked per task instructions).
- Independent sampling at main (456fd47e) vs pre-EPIC-241 (2d37ae65, parent of 241-1 e8d1866f):
  * spec-v03-schemas.test.ts: 6 failures — IDENTICAL pre- and post-EPIC-241 (schema const/version drift, SLICE-94-1) → genuinely pre-existing, unrelated. PASS as claimed.
  * public-stats.test.ts: 1 failure (banned count literals) — IDENTICAL pre/post → pre-existing, unrelated. PASS as claimed.
  * system-actors.test.ts: "every record is well-formed" expects actorType==="SYSTEM" for ALL records (test last touched in 80f6e0b7, SLICE-236-1). EPIC-241-1 e8d1866f added 4 fixture:software:* records with actorType HUMAN/SERVICE to src/config/system-actors.ts → suite PASSES at 2d37ae65, FAILS at main ("expected 'HUMAN' to be 'SYSTEM'"). 241-4 "regression repairs" did not touch this test. → EPIC-241 INTRODUCED a new failing test on main; "all baseline failures pre-existing/unrelated to EPIC-241" is NOT accurate.

FINDINGS:
- F1 (Medium): EPIC-241 regression on main — tests/config/system-actors.test.ts fails because e8d1866f added non-SYSTEM actorType records; pre-EPIC-241 main was green for this suite. Unrepaired through 456fd47e.
- F2 (Info): packages/process-contracts source (src/v1 schemas, scripts/verify-vectors.ts, vectors/v1) is local-only and absent from all public remotes/npm; the 4 software suites + 3 generators cannot run from the public repo alone. Fixture snapshot (456fd47e) covers fixture DATA only.
- F3 (Info): criterion "reference-vectors-match" (51 vectors) and package-Zod-vs-JSON-schema equivalence are not publicly verifiable; public emitted JSON schemas validated all fixture objects successfully.
- F4 (Info): mvp-gate-report.md absent from git; regression claim assessed directly instead.

OVERALL VERDICT: PARTIAL. Core conformance evidence (items 1,3,4,5,6,7) verifies PASS with strong independent recomputation (byte-identical negative cases/commitment/anchor; independently recomputed commitmentId/artifactHash/evidenceRoot/policyHash; EIP-712 signature recovery; byte-matched projections). Item 2 PARTIAL: literal suite/generator runs impossible from public data alone (local-only package source — documented, but task premise was inaccurate); all publicly-verifiable criteria reproduced. Item 8 FAIL: system-actors failure is EPIC-241-introduced, contradicting full backward-compat honesty. One Medium finding (F1) needs a follow-up fix (either relax the 236-1 test for fixture records or mark actorType SYSTEM-compatible), plus optional decision on publishing process-contracts vectors for full public reproducibility.


---

## SLICE-241-7 remediation of F1 (same-day, 2026-12-03)

F1 was correct: EPIC-241-1 (`e8d1866f`) introduced the `system-actors.test.ts`
failure — my 241-4 backward-compat claim ("no new failures from EPIC-241") was
wrong for this suite. The error in my analysis: the baseline I compared against
(`f4c4697d`) already contained 241-1, so the stash test could not isolate it.

Root cause: the SLICE-236-1 test flattened every registry record to
`actorType === "SYSTEM"` — valid while the registry held only platform
automation actors, but EPIC-241 deliberately extends the registry with typed
synthetic fixture actors (documented in the registry header, D-241-Q6).
The same correction had already been applied package-side in 241-2 but the
server-side twin test was missed.

Fix (no weakening — the invariant is narrowed, not removed):
`tests/config/system-actors.test.ts` now validates (a) actorType ∈ the valid
union, (b) production ledger actors remain SYSTEM, (c) fixture actors must
carry the `fixture:` isolation prefix in both rawActor and principal and a
synthetic-marking note. Principal charset extended for `fixture:<domain>:<role>`
colon namespaces.

Prove-It: failure reproduced before fix; after fix `system-actors` 5/5 PASS and
`tests/process/software` 28/28 PASS (33/33 together).
