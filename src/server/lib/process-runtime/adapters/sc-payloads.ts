/**
 * SLICE-245-9 (EPIC-245, audit H-6): supply-chain adapter boundary
 * schemas — split from supply-chain.ts for the max-lines limit.
 *
 * Payloads carry ROUTING ONLY: shipmentId, hopIndex, evidence, offer
 * terms. Money bindings (client, receiver, amountUsdc, chainId) never
 * travel in payload — the adapter derives them from the plan
 * (shipmentState) and the caller's eip155 identity.
 */
import { z } from "zod";

export const EVM = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const DECIMAL_USDC = z
  .string()
  .regex(/^\d{1,18}(\.\d{1,18})?$/, "amountUsdc must be a decimal string");
const HashOpt = z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional();

const HopSpecIn = z.object({
  receiver: EVM,
  amountUsdc: DECIMAL_USDC,
  what: z.string().max(256).optional(),
  where: z.string().max(256).optional(),
  why: z.string().max(256).optional(),
  ttlSec: z.number().int().positive().optional(),
});

export const OfferPayload = z
  .object({
    shipmentId: z.string().min(1).max(128),
    hops: z.array(HopSpecIn).min(1).max(64),
  })
  .strict();
export const AcceptPayload = z
  .object({
    shipmentId: z.string().min(1).max(128),
    hopIndex: z.number().int().min(0).max(63),
    offerRef: z.string().min(1).max(512),
  })
  .strict();
export const HandoffPayload = z
  .object({
    shipmentId: z.string().min(1).max(128),
    hopIndex: z.number().int().min(0).max(63),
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
    roles: z.unknown().optional(),
    evidenceRefs: z.unknown().optional(),
  })
  .strict();
export const SettlePayload = z
  .object({
    shipmentId: z.string().min(1).max(128),
    hopIndex: z.number().int().min(0).max(63),
    rail: z.enum(["x402", "escrow", "gateway", "direct", "other"]).optional(),
  })
  .strict();
export const VerifyPayload = z
  .object({
    shipmentId: z.string().min(1).max(128),
    hopIndex: z.number().int().min(0).max(63),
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
