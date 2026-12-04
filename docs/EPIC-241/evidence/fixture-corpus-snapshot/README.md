# Software conformance fixture v1 (synthetic)

Portable static corpus for EPIC-241 SLICE-241-2. It is **zero-IO**: JSON/Markdown
only, no executable code, no network fetch requirement, no credential or key
material, and no production adoption claim. Every identity uses the explicit
`fixture:software:*` marker; review signature material is declared-attestation
fixture data only and is not a cryptographic proof.

The green path is commit → CI pass → review approve → release. Branch inputs
also include CI fail and review request-changes so a green-path-only fixture
cannot masquerade as complete conformance evidence. Release-gate policy digests
use the portable digest convention `SHA-256("agentbadge.policy:" + RFC8785(policy))`.

`artifacts/*.content.json` files are the synthetic document bytes for this
corpus. Their sibling `*.document.json` DocumentArtifact objects must carry
`contentDigest.value = SHA-256(exact content-file bytes)`; tests recompute the
bytes rather than trusting the declared digest.
