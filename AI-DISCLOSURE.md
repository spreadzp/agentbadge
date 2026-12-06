# AI tooling disclosure — ETHGlobal Agentic Markets

This submission uses AI-assisted software development. This file is the
explicit disclosure required by the hackathon rules.

## Tools used

- **Devin / Cognition SWE agents** — implementation assistance, code review
  support, test authoring, documentation edits, deployment verification, and
  hackathon-readiness hardening.

No AI-generated voiceover is used or planned for the demo video. The video
must use the human maintainer's real voice.

## Areas where AI assistance was used

AI assistance materially contributed to:

- scaffolding and implementing `packages/x402-hedera`;
- Hedera x402 merchant middleware and payer-client integration work;
- dynamic scan metering, usage-record and evidence-related implementation;
- unit/route tests and verification scripts;
- the `/hackathon/agentic-markets` judge page, including the browser-playable
  verification console;
- README, quickstart and submission-documentation edits;
- deployment and post-deploy verification support.

This should be read as **heavy AI assistance**, not as a purely handwritten
implementation.

## Human maintainer role

The human maintainer:

- set the product direction and hackathon strategy;
- chose the continuity/submission framing and prize target;
- reviewed major architectural and packaging decisions;
- controlled production credentials, infrastructure and account access;
- approved merge, deployment and submission steps;
- remains responsible for final review, final answers in the submission form,
  and the human-voiced demo video.

## Verification and accountability

AI-generated or AI-assisted changes were not treated as self-certifying. The
submission was checked through a combination of:

- TypeScript typechecking;
- targeted Vitest coverage;
- lint/static checks where applicable;
- independent live HTTP verification;
- real Hedera testnet settlement;
- Hashscan and mirror-node transaction verification;
- manual maintainer review before final submission.

## Planning artifacts

Development used an EPIC/SLICE-style spec-driven workflow. Selected public
planning/spec artifacts are distilled in
[`docs/AGENTIC-MARKETS-SUBMISSION.md`](docs/AGENTIC-MARKETS-SUBMISSION.md).
Operational notes that only describe local machine state or credential
locations are intentionally not published. The reproducible public artifacts
are the live verification hub, this README, the quickstart, the SDK source,
public pull requests, tags, Hashscan transactions and the usage endpoint.
