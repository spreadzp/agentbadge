/**
 * EPIC-268 / SLICE-268-05 — advisory flag explanations (D-266-34).
 *
 * Flags come from canonical replay — never authored in packages.
 * Each known flag gets a human explanation; the copy is careful to
 * say what it is NOT: a flag is advisory ("data requires policy
 * review"), never a verdict, never a failed check.
 */

export interface FlagExplanation {
  title: string;
  body: string;
}

/** Null-prototype table — flag strings are upstream data; a flag
 *  named "constructor" must return the generic explanation, never
 *  an Object.prototype member (268-08 audit M-4). */
const KNOWN: Record<string, FlagExplanation> = Object.assign(
  Object.create(null),
  {
    tempViolation: {
      title: "Temperature excursion",
      body: "A sensor evidence inside this step reported an out-of-range temperature. Advisory flag — the data requires policy review; it is not a verdict.",
    },
    gpsAnomaly: {
      title: "GPS anomaly",
      body: "A GPS evidence reported an inconsistent position for this step. Advisory flag — requires policy review; not a verdict.",
    },
    counterpartyIssued: {
      title: "Counterparty-issued evidence",
      body: "Evidence on this step was issued by a counterparty rather than an independent source. A provenance note about who asserted the data — not a quality verdict.",
    },
    missingEvidence: {
      title: "Missing evidence",
      body: "Evidence expected on this step did not arrive. This is an absence fact — missing, not failed: an inconclusive state, not a negative verdict.",
    },
    failedVerdict: {
      title: "Failed verdict",
      body: "A verification check on this step did not pass. Distinct from missing evidence (nothing arrived) and inconclusive (could not be checked).",
    },
    inconclusive: {
      title: "Inconclusive verification",
      body: "A check could not be performed to a conclusion — the data exists but is insufficient for a verdict.",
    },
  },
);

export function explainFlag(flag: string): FlagExplanation {
  const clean = flag.replace(/[\p{Cc}\p{Cf}]/gu, "");
  return (
    KNOWN[clean] ?? {
      title: clean,
      body: "Advisory flag raised by the canonical replay pipeline. Advisory means the data asks for policy review — it is not a verdict.",
    }
  );
}
