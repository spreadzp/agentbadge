/**
 * SLICE-234-48 regression: durable spend-decision idempotency.
 * Khan fault-lab conceptual mirror: replay-not-forward, in-flight
 * coalesce, key-reuse conflict, canonical key-order independence,
 * unkeyed repeat control — over the SpendLedger backends.
 */
import { describe, expect, it } from "vitest";

import {
  createMemorySpendLedger,
  type SpendEntry,
} from "../../src/server/lib/agent-wallet/ledger";
import {
  beginDigestParts,
  canonicalJson,
  claimKeyedEntry,
  keyedSpendId,
  requestDigest,
} from "../../src/server/lib/agent-wallet/spend-decision";

const W = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as `0x${string}`;

function shell(amountUsd = 5, refId = "x402:POST /api/eaas/x"): SpendEntry {
  return {
    id: keyedSpendId(W, "x402", "K1"),
    wallet: W,
    amountUsd,
    kind: "x402",
    refId,
    state: "reserved",
    at: Date.now(),
  };
}
function digest(amount = 5, payload?: unknown) {
  return requestDigest(
    beginDigestParts({
      wallet: W,
      kind: "x402",
      requestedAmountUsd: amount,
      refId: "x402:POST /api/eaas/x",
      ...(payload !== undefined ? { payload } : {}),
    }),
  );
}
const CLAIM = (d: string) => ({ key: "K1", digest: d });

describe("spend-decision-store", () => {
  it("same key + same payload sequential → exactly one reserved entry, replay", async () => {
    const ledger = createMemorySpendLedger();
    const d = digest();
    const first = await claimKeyedEntry(ledger, shell(), CLAIM(d));
    expect(first.outcome).toBe("claimed");
    // settle the first, then retry the same logical spend
    await ledger.transition(shell().id, "settled", "0xtx");
    const second = await claimKeyedEntry(ledger, shell(), CLAIM(d));
    expect(second.outcome).toBe("replay");
    if (second.outcome === "replay") {
      expect(second.entry.state).toBe("settled");
      expect(second.entry.id).toBe(shell().id);
    }
    const all = await ledger.listByWallet(W);
    expect(all).toHaveLength(1); // NO second reserve
  });

  it("same key + changed amount → conflict, zero new entries", async () => {
    const ledger = createMemorySpendLedger();
    await claimKeyedEntry(ledger, shell(), CLAIM(digest(5)));
    await ledger.transition(shell().id, "settled");
    const conflict = await claimKeyedEntry(ledger, shell(7), CLAIM(digest(7)));
    expect(conflict.outcome).toBe("conflict");
    expect(await ledger.listByWallet(W)).toHaveLength(1);
  });

  it("concurrent same-key begins → exactly one reservation", async () => {
    const ledger = createMemorySpendLedger();
    const d = digest();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        claimKeyedEntry(ledger, shell(), CLAIM(d), {
          waitMs: 50,
          pollMs: 5,
        }),
      ),
    );
    const claimed = results.filter((r) => r.outcome === "claimed");
    expect(claimed).toHaveLength(1);
    // losers see in_flight (still reserved) — never a parallel reserve
    for (const r of results) {
      if (r.outcome !== "claimed") expect(r.outcome).toBe("in_flight");
    }
    expect(await ledger.listByWallet(W)).toHaveLength(1);
  });

  it("in-flight coalesce: wait resolves to replay once terminal", async () => {
    const ledger = createMemorySpendLedger();
    const d = digest();
    await claimKeyedEntry(ledger, shell(), CLAIM(d));
    // complete the first after 30ms — the second claim should observe it
    setTimeout(() => {
      void ledger.transition(shell().id, "settled", "0xtx");
    }, 30);
    const second = await claimKeyedEntry(ledger, shell(), CLAIM(d), {
      waitMs: 1_000,
      pollMs: 10,
    });
    expect(second.outcome).toBe("replay");
    expect(await ledger.listByWallet(W)).toHaveLength(1);
  });

  it("replay after released/failed → stored decision, no re-decide", async () => {
    const ledger = createMemorySpendLedger();
    const d = digest();
    await claimKeyedEntry(ledger, shell(), CLAIM(d));
    await ledger.transition(shell().id, "failed");
    const r = await claimKeyedEntry(ledger, shell(), CLAIM(d));
    expect(r.outcome).toBe("replay");
    if (r.outcome === "replay") expect(r.entry.state).toBe("failed");
    expect(await ledger.listByWallet(W)).toHaveLength(1);
  });

  it("canonical digest is key-order independent", () => {
    const a = canonicalJson({ x: 1, y: { b: 2, a: 1 }, z: [1, 2] });
    const b = canonicalJson({ z: [1, 2], y: { a: 1, b: 2 }, x: 1 });
    expect(a).toBe(b);
    expect(
      requestDigest({ a: 1, b: 2 }) === requestDigest({ b: 2, a: 1 }),
    ).toBe(true);
  });

  it("clamped replay: digest uses REQUESTED amount, not effective", () => {
    // retry after clamp carries the same requested amount → same digest
    const d1 = digest(100); // requested 100, clamped to cap=10
    const d2 = digest(100);
    expect(d1).toBe(d2);
    expect(digest(100)).not.toBe(digest(10));
  });

  it("different keys are independent decisions", async () => {
    const ledger = createMemorySpendLedger();
    const d = digest();
    const e1 = shell();
    const e2 = { ...shell(), id: keyedSpendId(W, "x402", "K2") };
    const r1 = await claimKeyedEntry(ledger, e1, CLAIM(d));
    const r2 = await claimKeyedEntry(ledger, e2, { key: "K2", digest: d });
    expect(r1.outcome).toBe("claimed");
    expect(r2.outcome).toBe("claimed");
    expect(await ledger.listByWallet(W)).toHaveLength(2);
  });

  it("unkeyed control: distinct random ids never coalesce", async () => {
    // non-keyed path behavior — plain ledger inserts of independent
    // purchases with same params create separate entries (control).
    const ledger = createMemorySpendLedger();
    const mk = (id: string): SpendEntry => ({ ...shell(), id });
    await ledger.insert(mk("sp_aaa"));
    await ledger.insert(mk("sp_bbb"));
    expect(await ledger.listByWallet(W)).toHaveLength(2);
  });

  it("digest mismatch on in-flight entry → conflict, not parallel reserve", async () => {
    const ledger = createMemorySpendLedger();
    await claimKeyedEntry(ledger, shell(), CLAIM(digest(5)));
    // entry still reserved (in flight); retry with different payload
    const r = await claimKeyedEntry(ledger, shell(9), CLAIM(digest(9)), {
      waitMs: 30,
      pollMs: 5,
    });
    expect(r.outcome).toBe("conflict");
    expect(await ledger.listByWallet(W)).toHaveLength(1);
  });

  it("keyed entries persist idempotencyKey/requestDigest on the entry", async () => {
    const ledger = createMemorySpendLedger();
    const d = digest();
    await claimKeyedEntry(ledger, shell(), CLAIM(d));
    const stored = await ledger.get(shell().id, W);
    expect(stored?.idempotencyKey).toBe("K1");
    expect(stored?.requestDigest).toBe(d);
  });
});
