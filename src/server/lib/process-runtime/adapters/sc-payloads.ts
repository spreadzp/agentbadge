/**
 * SLICE-245-9 (EPIC-245, audit H-6): supply-chain adapter boundary
 * schemas — split from supply-chain.ts for the max-lines limit.
 *
 * Payloads carry ROUTING ONLY: shipmentId (optional — binds to the
 * instance context when present, R2 H-3), hopIndex, evidence, offer
 * terms. Money bindings (client, receiver, amountUsdc, chainId)
 * never travel in payload — the adapter derives them from the plan
 * (shipmentState) and the caller's eip155 identity.
 */
import { z } from "zod";

export const EVM = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const DECIMAL_USDC = z
  .string()
  .regex(/^\d{1,18}(\.\d{1,18})?$/, "amountUsdc must be a decimal string");
const HashOpt = z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional();

/** Per-hop workflows register at most 51 hops (R2 M-2 cap). */
const HOP_INDEX = z.number().int().min(0).max(50);
const ShipmentId = z.string().min(1).max(128).optional();

const HopSpecIn = z.object({
  receiver: EVM,
  amountUsdc: DECIMAL_USDC,
  what: z.string().max(256).optional(),
  where: z.string().max(256).optional(),
  why: z.string().max(256).optional(),
  ttlSec: z.number().int().positive().optional(),
});

/** Bounded blob for domain-validated extras (R2 M-9): the domain
 *  parses roles/evidenceRefs internally, but the runtime bounds the
 *  byte size at the boundary so a giant blob can't ride through. */
const BoundedJson = z
  .unknown()
  .refine(
    (v) => v === undefined || JSON.stringify(v).length <= 4_096,
    "bounded json must fit 4KiB",
  )
  .optional();

export const OfferPayload = z
  .object({
    shipmentId: ShipmentId,
    hops: z.array(HopSpecIn).min(1).max(51),
  })
  .strict();
export const AcceptPayload = z
  .object({
    shipmentId: ShipmentId,
    hopIndex: HOP_INDEX,
    offerRef: z.string().min(1).max(512),
  })
  .strict();
export const HandoffPayload = z
  .object({
    shipmentId: ShipmentId,
    hopIndex: HOP_INDEX,
    deliverableHash: HashOpt,
    proofOfDelivery: z.string().max(8_192).optional(),
    epcis: z
      .object({
        what: z.string().max(256).optional(),
        where: z.string().max(256).optional(),
        why: z.string().max(256).optional(),
      })
      .strict()
      .optional(),
    roles: BoundedJson,
    evidenceRefs: BoundedJson,
  })
  .strict();
export const SettlePayload = z
  .object({
    shipmentId: ShipmentId,
    hopIndex: HOP_INDEX,
    rail: z.enum(["x402", "escrow", "gateway", "direct", "other"]).optional(),
  })
  .strict();
export const VerifyPayload = z
  .object({
    shipmentId: ShipmentId,
    hopIndex: HOP_INDEX,
    outcome: z.enum(["pass", "fail", "inconclusive"]),
    deliverableHash: HashOpt,
    score: z.number().min(0).max(1_000_000).optional(),
    txHash: HashOpt,
    policyRef: z.string().max(512).optional(),
    criteriaDigest: HashOpt,
    evidenceHash: HashOpt,
    verifierVersion: z.string().max(64).optional(),
  })
  .strict();
