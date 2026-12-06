/**
 * SLICE-283-6: short-lived in-process correlation between x402 settlement
 * hooks and the Hono response they paid for.
 *
 * Hackathon tradeoff: x402 lifecycle hooks do not propagate settlement into
 * Hono context, so this module is a process-local bridge. The key is the
 * payment header hash, which is exact for one payment attempt; post-hackathon
 * this should become first-class context propagation in the x402 adapter.
 */
import { createHash } from "node:crypto";

export interface SettlementUsageFact {
  correlationKey: string;
  txId: string;
  payer: string | null;
  skuId: string;
  paidAmountAtomic: string;
  recordedAtMs: number;
}

const TTL_MS = 60_000;
const MAX_KEYS = 200;
const facts = new Map<string, SettlementUsageFact>();

export function usageCorrelationKey(paymentHeader: string): string {
  return createHash("sha256").update(paymentHeader).digest("hex");
}

function prune(nowMs = Date.now()): void {
  for (const [key, fact] of facts) {
    if (nowMs - fact.recordedAtMs > TTL_MS) facts.delete(key);
  }
  while (facts.size > MAX_KEYS) {
    const oldest = facts.keys().next().value as string | undefined;
    if (!oldest) break;
    facts.delete(oldest);
  }
}

export function pushSettlementFact(fact: SettlementUsageFact): void {
  prune();
  facts.set(fact.correlationKey, fact);
}

export function popSettlementFact(correlationKey: string): SettlementUsageFact | null {
  prune();
  const fact = facts.get(correlationKey) ?? null;
  if (fact) facts.delete(correlationKey);
  return fact;
}

export function peekSettlementFactCount(): number {
  prune();
  return facts.size;
}

export function resetSettlementCorrelationForTests(): void {
  facts.clear();
}
