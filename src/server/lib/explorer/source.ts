/**
 * EPIC-267 / SLICE-267-03 — canonical-source read seam.
 *
 * Dispatches a registry-published processId to its canonical read,
 * adapts the result into ExplorerProcessDetail, and stamps an honest
 * SnapshotMeta (D-266-31):
 *   shipment          → "ledger:<W>" where W = max ledgerSeq of the
 *                       covered prefix; CONSISTENT only when the store
 *                       read matches the replay's coverage exactly —
 *                       a stream that grew mid-read is DEGRADED, never
 *                       silently stale (G69/G70).
 *   process-demo-task → "pdemo:<ms>" (no ledgerSeq exists — never a
 *                       fabricated watermark); DEGRADED when the
 *                       source's own reconcile marks settlement
 *                       "inconsistent".
 * No second replay engine: each source calls its canonical read
 * (shipmentReplay / buildTaskView), the adapter transforms verbatim.
 */

import { createHash } from "node:crypto";
import type { Database } from "@agentbadge/database";
import { getDatabase } from "../database";
import { getAgentRegistrationStore } from "../agent-registration/store";
import { defaultProviders } from "../process-demo/providers";
import {
  defaultEscrowAdapter,
  defaultVerifierAdapter,
  defaultVerdictSigner,
} from "../process-demo/settlement-adapters";
import { buildTaskView } from "../process-demo/read-model";
import { ProcessDemoError } from "../process-demo/service";
import type { ProcessDemoDeps } from "../process-demo/service";
import {
  REPLAY_MAX_EVENTS,
  shipmentReplay,
} from "../econ-ledger/supply-chain/replay";
import { SHIPMENT_SOURCE } from "../econ-ledger/supply-chain/state";
import { logger } from "@agentbadge/passport/logger";
import { shipmentToExplorer } from "./adapters-shipment";
import { demoTaskToExplorer } from "./adapters-demo";
import type {
  ExplorerEnvironment,
  ExplorerProcessDetail,
} from "./contract";
import type { PublicationEntry, SnapshotMeta } from "./view";

export type ExplorerReadFailure =
  | "NOT_FOUND"
  | "SOURCE_UNAVAILABLE"
  | "DATA_UNAVAILABLE"
  | "NO_REPLAY_AVAILABLE";

export class ExplorerReadError extends Error {
  constructor(
    readonly code: ExplorerReadFailure,
    message: string,
  ) {
    super(message);
    this.name = "ExplorerReadError";
  }
}

export interface ExplorerSourceDeps {
  /** Injectable for tests; prod default = getDatabase(). */
  getDb?: () => Database;
  /** Injectable for tests; prod default mirrors process-demo/public. */
  demoDeps?: () => ProcessDemoDeps;
  /** Source-level environment constant (settlement chain). */
  environment?: ExplorerEnvironment;
  now?: () => number;
}

export interface ExplorerProcessRead {
  detail: ExplorerProcessDetail;
  snapshot: SnapshotMeta;
}

function defaultDemoDeps(getDb: () => Database): () => ProcessDemoDeps {
  return () => {
    const db = getDb();
    return {
      stores: db.processDemo,
      finops: db.finops,
      registrations: getAgentRegistrationStore(),
      providers: defaultProviders(process.env),
      escrow: defaultEscrowAdapter(process.env),
      verifier: defaultVerifierAdapter(process.env),
      verdictSigner: defaultVerdictSigner(process.env),
    };
  };
}

/** Read one published process through its canonical source. */
export async function readExplorerProcess(
  entry: Pick<PublicationEntry, "processId" | "sourceType">,
  deps: ExplorerSourceDeps = {},
): Promise<ExplorerProcessRead> {
  const env = deps.environment ?? "TESTNET";
  const now = deps.now ?? Date.now;
  switch (entry.sourceType) {
    case "shipment":
      return readShipment(entry.processId, deps, env, now);
    case "process-demo-task":
      return readDemoTask(entry.processId, deps, env, now);
    default:
      throw new ExplorerReadError(
        "DATA_UNAVAILABLE",
        `unmapped sourceType ${entry.sourceType}`,
      );
  }
}

async function readShipment(
  shipmentId: string,
  deps: ExplorerSourceDeps,
  env: ExplorerEnvironment,
  now: () => number,
): Promise<ExplorerProcessRead> {
  const db = (deps.getDb ?? getDatabase)();
  if (db.db === null) {
    throw new ExplorerReadError("SOURCE_UNAVAILABLE", "ledger disabled");
  }
  let replay;
  try {
    replay = await shipmentReplay(db.econLedger, shipmentId);
  } catch (err) {
    logger.error("explorer shipment replay failed", {
      shipmentId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ExplorerReadError("DATA_UNAVAILABLE", "ledger read failed");
  }
  if (replay === null) {
    throw new ExplorerReadError(
      "NO_REPLAY_AVAILABLE",
      `no replayable shipment ${shipmentId}`,
    );
  }
  // Coverage check (bounded): one more row than the replay consumed —
  // a larger count means the stream grew after the replay's own read
  // and the view is honestly DEGRADED, never silently stale.
  let covered;
  try {
    covered = await db.econLedger.listBySourceId(
      SHIPMENT_SOURCE,
      shipmentId,
      { limit: Math.min(replay.timeline.length + 1, REPLAY_MAX_EVENTS + 1) },
    );
  } catch (err) {
    logger.error("explorer coverage read failed", {
      shipmentId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ExplorerReadError("DATA_UNAVAILABLE", "coverage read failed");
  }
  // Append-only + seq-ordered: equal counts ⇒ identical covered set.
  const consistent = covered.length === replay.timeline.length;
  const lastCovered = covered[Math.min(covered.length, replay.timeline.length) - 1];
  const watermark = lastCovered?.ledgerSeq;
  return {
    detail: shipmentToExplorer(replay, env),
    snapshot: {
      snapshotVersion: `ledger:${watermark ?? 0}`,
      generatedAt: new Date(now()).toISOString(),
      consistency: consistent ? "CONSISTENT" : "DEGRADED",
      appliedThroughSeq:
        watermark === undefined ? undefined : watermark.toString(),
    },
  };
}

async function readDemoTask(
  taskId: string,
  deps: ExplorerSourceDeps,
  env: ExplorerEnvironment,
  now: () => number,
): Promise<ExplorerProcessRead> {
  const getDb = deps.getDb ?? getDatabase;
  const demoDeps = deps.demoDeps ?? defaultDemoDeps(getDb);
  let view;
  try {
    view = await buildTaskView(taskId, demoDeps());
  } catch (err) {
    if (err instanceof ProcessDemoError && err.status === 404) {
      throw new ExplorerReadError("NOT_FOUND", `unknown task ${taskId}`);
    }
    logger.error("explorer demo-task read failed", {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ExplorerReadError("DATA_UNAVAILABLE", "demo read failed");
  }
  const inconsistent =
    view.settlement.state === "inconsistent" ||
    view.settlement.obligations.some((o) => o.status === "INCONSISTENT");
  return {
    detail: demoTaskToExplorer(view, env),
    snapshot: {
      // No ledgerSeq on this source — version = content hash of the
      // canonical view: identical read → identical version, changed
      // state → grown version (AC #4), never a fabricated seq.
      snapshotVersion: `pdemo:${createHash("sha256")
        .update(Buffer.from(JSON.stringify(view), "utf8"))
        .digest("hex")
        .slice(0, 16)}`,
      generatedAt: new Date(now()).toISOString(),
      consistency: inconsistent ? "DEGRADED" : "CONSISTENT",
    },
  };
}
