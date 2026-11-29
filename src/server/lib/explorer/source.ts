/**
 * EPIC-267 / SLICE-267-03 — canonical-source read seam.
 *
 * Dispatches a registry-published processId to its canonical read,
 * adapts the result into ExplorerProcessDetail, and stamps an honest
 * SnapshotMeta (D-266-31):
 *   shipment          → pin+bound (267-04): peek max ledgerSeq W of
 *                       the shipment's own stream, replay bounded
 *                       `seq < W+1` — the view IS the state at W by
 *                       construction (G62); DEGRADED only when the
 *                       timeline count shortfalls the covered set
 *                       (projection anomaly, G70).
 *   process-demo-task → "pdemo:<content-hash>" (no ledgerSeq exists
 *                       — never a fabricated watermark); DEGRADED when
 *                       the source's own reconcile marks settlement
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
  // Pin+bound (D-266-31, 267-04): peek the stream's own max ledgerSeq
  // W, then replay bounded `seq < W+1` — the response IS the state at
  // W by construction, immune to appends that land mid-read (G62).
  // The peek doubles as the over-cap check (cap+1 read, replay's own
  // honesty bound) — an over-long stream refuses before projecting.
  let peek;
  try {
    peek = await db.econLedger.listBySourceId(SHIPMENT_SOURCE, shipmentId, {
      limit: REPLAY_MAX_EVENTS + 1,
    });
  } catch (err) {
    logger.error("explorer watermark read failed", {
      shipmentId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ExplorerReadError("DATA_UNAVAILABLE", "watermark read failed");
  }
  if (peek.length === 0 || peek.length > REPLAY_MAX_EVENTS) {
    throw new ExplorerReadError(
      "NO_REPLAY_AVAILABLE",
      `no replayable shipment ${shipmentId}`,
    );
  }
  const watermark = peek.reduce(
    (max, r) => (r.ledgerSeq > max ? r.ledgerSeq : max),
    0n,
  );
  let replay;
  try {
    replay = await shipmentReplay(db.econLedger, shipmentId, {
      beforeLedgerSeq: watermark + 1n,
    });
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
  // Coverage sanity: replay's timeline is 1:1 with the stream — a
  // shortfall vs the peeked set means the projection dropped events
  // (over-cap hop prune, parse loss) → honestly DEGRADED, never a
  // pretty CONSISTENT (G70).
  const consistent = replay.timeline.length === peek.length;
  return {
    detail: shipmentToExplorer(replay, env),
    snapshot: {
      snapshotVersion: `ledger:${watermark}`,
      generatedAt: new Date(now()).toISOString(),
      consistency: consistent ? "CONSISTENT" : "DEGRADED",
      appliedThroughSeq: watermark.toString(),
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
