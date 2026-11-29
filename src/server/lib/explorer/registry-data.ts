/**
 * EPIC-267 / SLICE-267-02 — curated publication entries (D-266-30).
 *
 * THE allowlist: a process is publicly visible only by being listed
 * here — no wildcard, no ledger enumeration (G66). Entries carry
 * visibility + presentational metadata ONLY; the registry never
 * stores status/trust/economics — those are always live canonical
 * reads at serving time (G67).
 *
 * Curation interface (O3): a PR editing this file — operator review
 * in git, deploy ships the change. Entries are validated against
 * PublicationEntrySchema at module load: a malformed entry fails
 * the process boot loudly, never serves a half-good list.
 */

import { z } from "zod";
import { PublicationEntrySchema } from "./view";

const entries: unknown[] = [
  {
    // Gate r3 candidate: real 3-hop ERC-8183 custody run on Arc
    // testnet — canonical replay GET /api/ledger/shipments/dogfood-1794151620383
    // (supply-chain-live-testnet article, jobs 66/67/68, completed).
    processId: "dogfood-1794151620383",
    sourceType: "shipment",
    order: 0,
    featuredLabel: "Proof of Freshness — cold-chain run",
    description:
      "Three-hop custody handoff settled on-chain — the first real " +
      "shipment published to the explorer.",
    publishedAt: "2026-11-29T00:00:00Z",
    visible: true,
  },
  {
    // Second canonical source: the c69 process-demo showcase task on
    // agentbadge.xyz (PD_SHOWCASE_TASK_ID = this id on prod).
    processId: "10d70100-85f7-4ad2-a042-22cc65c36c18",
    sourceType: "process-demo-task",
    order: 1,
    featuredLabel: "Agent work — canonical demo task",
    description:
      "A real agent execution with on-chain escrow, three-factor " +
      "verification and settled obligations.",
    publishedAt: "2026-11-29T00:00:00Z",
    visible: true,
  },
  {
    // Withdrawal path, exercised live by verify-epic-267.sh: a
    // registered-but-hidden id serves 404 PROCESS_HIDDEN (G68). The
    // visibility check short-circuits before any canonical read, so
    // the process need not exist to prove the denial semantics.
    processId: "shp-explorer-withdrawn",
    sourceType: "shipment",
    order: 2,
    description: "Withdrawn — retained to prove the hidden-state API path.",
    publishedAt: "2026-11-29T00:00:00Z",
    visible: false,
  },
];

/** Validated at load — a bad entry throws here, before any request. */
export const PUBLICATION_ENTRIES = z
  .array(PublicationEntrySchema)
  .min(1)
  .parse(entries);
