/**
 * SLICE-282-3: production wiring for the receipt-pull route — binds
 * the DB-backed stores, the venue-network chain probe, three RL
 * buckets, and the legacy refund-log coexist lookup.
 *
 * Deps resolve lazily on first request: the Database singleton and
 * ARC envs are not guaranteed at module-import time in tests.
 */
import { getConfig } from "../../../config/env";
import { MemoryStore } from "../../middleware/rate-limit.js";
import { getDatabase } from "../../lib/database.js";
import { createJsonRefundLog } from "../../lib/refund-log.js";
import { econLedgerOrNull } from "../../lib/econ-ledger/emit.js";
import { resolveVenueNetwork } from "../../lib/venue/chain.js";
import {
  createViemAuthChain,
  createViemReceiptChain,
} from "../../lib/x402-receipt/chain.js";
import {
  createX402ReceiptRoutes,
  type X402ReceiptDeps,
} from "./x402-receipt.js";
import {
  ARC_MAINNET_CAIP2,
  ARC_TESTNET_CAIP2,
} from "@agentbadge/payments";

const num = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

let _deps: X402ReceiptDeps | null = null;

function liveDeps(): X402ReceiptDeps {
  if (_deps) return _deps;
  const db = getDatabase();
  const ledger = econLedgerOrNull();
  const net = resolveVenueNetwork();
  const caip2 =
    net.name === "mainnet" ? ARC_MAINNET_CAIP2 : ARC_TESTNET_CAIP2;
  // arc-audit M5: USDC comes from the network registry — the mainnet
  // constant is wrong for any other chain the venue runs on.
  const usdc = net.chain.usdc as `0x${string}`;
  _deps = {
    stores: db.receiptPull,
    usageRecords: db.payments.usageRecords,
    // D-282-CN-5: delivered requires post-handler fulfillment evidence.
    // Null (DB disabled) is typed UNAVAILABLE in the response claims —
    // the verdict conservatively degrades to pending, never fake delivery.
    ...(ledger ? { econLedger: ledger } : {}),
    legacyRefunds: createJsonRefundLog(".data/refunds.json"),
    chain: createViemReceiptChain({
      rpcUrl: net.chain.rpcUrl,
      usdc,
    }),
    authChain: createViemAuthChain({ rpcUrl: net.chain.rpcUrl }),
    chainCaip2: caip2,
    asset: usdc,
    // C2: payee must equal the seller treasury (same source the
    // x402-gateway requirements use).
    payTo:
      getConfig().marketplace?.treasury ?? process.env.X402_PAY_TO ?? undefined,
    // M3: pin the signed origin behind proxies when configured.
    ...(process.env.RECEIPT_PULL_ORIGIN
      ? { origin: process.env.RECEIPT_PULL_ORIGIN }
      : {}),
    rl: {
      source: new MemoryStore(),
      payer: new MemoryStore(),
      rpc: new MemoryStore(),
    },
    rlMax: {
      // Stricter bucket on the no-record/RPC branch — the fallback
      // does an on-chain read per call (slice C14 + env overrides).
      source: num("RECEIPT_PULL_RL_SOURCE_MAX", 60),
      payer: num("RECEIPT_PULL_RL_PAYER_MAX", 30),
      rpc: num("RECEIPT_PULL_RL_RPC_MAX", 10),
    },
    rlWindowMs: num("RECEIPT_PULL_RL_WINDOW_MS", 60_000),
  };
  return _deps;
}

/** Mounted by well-known/index.ts — same shape as the other
 *  zero-dep sub-apps; resolves live deps inside each request. */
export const x402ReceiptRoutes = createX402ReceiptRoutes(liveDeps);
