/**
 * SLICE-223-4: x402PaymentService — gateway facade over the settle seam.
 *
 * Owns price resolution, requirement building, seam invocation, usage
 * recording, and payer→agentId resolution. Never reimplements
 * verification or settlement — those stay inside x402-settle-seam.ts
 * (D-223-4). Identity/payer/price/recipient are server-side derived;
 * client-provided values never reach the UsageRecord.
 */

import type { Context } from "hono";
import type { PaymentRouter } from "@agentbadge/circle-payments";
import { logger } from "@agentbadge/passport/logger";
import type {
  PaidResource,
  PaymentRequirements as GatewayPaymentRequirements,
  PriceResolution,
  PriceResolver,
  UsageRecordStorePort,
} from "@agentbadge/payments";
import { usdToUsdcAtomic } from "@agentbadge/payments";

import type { AgentWalletStore } from "../agent-wallet/registry.js";
import {
  createSettleSeam,
  type SettleSeamOptions,
  type SettleSeamResult,
} from "../x402-settle-seam.js";

export interface X402PaymentServiceDeps {
  router: PaymentRouter;
  /** Catalog-first resolver; may be absent → registry priceUsd used. */
  resolver?: PriceResolver;
  /** Payer-binding store (EPIC-155): wallet → agentId. */
  walletStore?: AgentWalletStore;
  /** UsageRecord persistence (223-1 port — memory or DB). */
  usageRecords?: UsageRecordStorePort;
  /** Treasury recipient for domain requirements. */
  recipient?: string;
  /** Seam factory — default atomic; two-phase/refunds via override. */
  createSeam?: (
    opts: SettleSeamOptions,
  ) => (c: Context) => Promise<SettleSeamResult | null>;
  /** Bazaar extension merge for PaymentRequired (D-223-8). */
  bazaarExtensionFor?: (
    resourceId: string,
  ) => Record<string, unknown> | undefined;
}

export interface X402PaymentService {
  /** Catalog-first price → fallback registry priceUsd. */
  resolvePrice(resource: PaidResource): Promise<PriceResolution>;
  /** Domain requirements for a resource at a resolved price. */
  buildRequirements(
    resource: PaidResource,
    resolved: PriceResolution,
  ): GatewayPaymentRequirements;
  /** USD price → USDC atomic via the router's advertised rails. */
  amountAtomicFor(resource: PaidResource, priceUsd: string): string;
  /** Delegated to the seam — returns result or null (seam stamped 402). */
  verifyAndSettle(
    c: Context,
    resource: PaidResource,
    amountAtomic: string,
  ): Promise<SettleSeamResult | null>;
  /**
   * Dedupe anchor — the settlement tx when available (two payments can
   * never collide), falling back to client idempotency headers, then a
   * random id. Client headers alone are NOT the anchor: a client could
   * reuse them across different payments and suppress usage records.
   */
  requestIdFor(c: Context, settle?: SettleSeamResult): string;
  /** Append-only usage write; null when store absent or duplicate. */
  recordUsage(input: {
    settleResult: SettleSeamResult;
    resource: PaidResource;
    requestId: string;
    agentId: string | null;
    paymentId?: string;
    payload?: unknown;
  }): Promise<import("@agentbadge/payments").PersistedUsageRecord | null>;
  /** wallet → agentId binding; null when unbound or store absent. */
  resolveAgentId(payerAddress: string): Promise<string | null>;
}

export function createX402PaymentService(
  deps: X402PaymentServiceDeps,
): X402PaymentService {
  const seamFactory = deps.createSeam ?? createSettleSeam;

  const resolvePrice: X402PaymentService["resolvePrice"] = async (
    resource,
  ) => {
    if (deps.resolver) {
      const r = await deps.resolver.resolve(resource);
      if (r) return r;
    }
    return {
      resourceId: resource.id,
      priceUsd: resource.priceUsd,
      source: "registry",
      resolvedAt: new Date(),
    };
  };

  const amountAtomicFor: X402PaymentService["amountAtomicFor"] = (
    resource,
    priceUsd,
  ) => usdToUsdcAtomic(priceUsd);

  const verifyAndSettle: X402PaymentService["verifyAndSettle"] = async (
    c,
    resource,
    amountAtomic,
  ) => {
    const seam = seamFactory({
      router: deps.router,
      amountAtomic: () => amountAtomic,
      description: resource.description,
      resourceUrl: c.req.url,
      ...(resource.bazaar && deps.bazaarExtensionFor
        ? { extensions: deps.bazaarExtensionFor(resource.id) }
        : {}),
    });
    return seam(c);
  };

  const recordUsage: X402PaymentService["recordUsage"] = async (input) => {
    const store = deps.usageRecords;
    if (!store) return null;
    const id = `ur_${crypto.randomUUID()}`;
    const row = await store.append({
      id,
      paymentId:
        input.paymentId ?? input.settleResult.tx ?? input.requestId,
      agentId: input.agentId,
      resource: input.resource.id,
      requestId: input.requestId,
      amount: input.settleResult.amountAtomic,
      currency: input.resource.currency,
      // Attribute what actually settled, not what the registry declared.
      network: input.settleResult.sourceChain ?? input.resource.network,
      // Lowercase at write AND lookup — the pull endpoint's getByNonce
      // key must collide with this row (282-3 landmine).
      payerAddress: input.settleResult.payer.toLowerCase(),
      nonce: input.settleResult.nonce?.toLowerCase() ?? null,
      txHash: input.settleResult.tx ?? null,
      createdAtMs: Date.now(),
      payload: input.payload ?? {},
    });
    // Defense-in-depth replay check: the facilitator rejects spent
    // nonces, but if the same tx ever lands under two records the
    // books must surface it instead of silently double-crediting.
    if (row) {
      const siblings = await store.listByPayment(row.paymentId);
      if (siblings.some((s) => s.id !== row.id)) {
        logger.warn(
          "x402-gateway: payment tx reused across usage records — possible replay",
          { tx: row.paymentId, resource: input.resource.id },
        );
      }
    }
    return row;
  };

  const resolveAgentId: X402PaymentService["resolveAgentId"] = async (
    payerAddress,
  ) => {
    if (!deps.walletStore) return null;
    const rec = await deps.walletStore.get(payerAddress);
    return rec?.agentId ?? null;
  };

  // M-5: the fulfillment-event schema caps requestId at 128 chars;
  // a client-controlled x-request-id beyond that would make
  // buildEconomicEvent throw and silently suppress paid evidence.
  // Cap at ingress instead — the event is emitted either way.
  const capReqId = (v: string | undefined): string | undefined =>
    v === undefined ? undefined : v.slice(0, 128);
  const requestIdFor: X402PaymentService["requestIdFor"] = (c, settle) =>
    settle?.tx ??
    capReqId(c.req.header("x-request-id")) ??
    capReqId(c.req.header("idempotency-key")) ??
    `req_${crypto.randomUUID()}`;

  return {
    resolvePrice,
    buildRequirements: (resource, resolved) => ({
      amount: amountAtomicFor(resource, resolved.priceUsd),
      currency: "USDC",
      network: resource.network,
      recipient: deps.recipient ?? "",
      description: resource.description,
      resourceId: resource.id,
    }),
    amountAtomicFor,
    verifyAndSettle,
    requestIdFor,
    recordUsage,
    resolveAgentId,
  };
}
