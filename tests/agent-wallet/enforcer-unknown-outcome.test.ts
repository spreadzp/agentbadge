/** D-282-CN / D-CN-246 conformance: an indeterminate external payment
 *  outcome must not release budget as if the spend definitively failed. */
import { describe, expect, it } from "vitest";
import { createMemorySpendLedger } from "../../src/server/lib/agent-wallet/ledger";
import { insertReserved } from "../../src/server/lib/agent-wallet/envelope";
import { createCompleter } from "../../src/server/lib/agent-wallet/enforcer-complete";

describe("spend enforcer unknown outcome", () => {
  it("unknown external payment outcome → failed/flagged, never released", async () => {
    const ledger = createMemorySpendLedger();
    const entry = await insertReserved(
      ledger, "0x2222222222222222222222222222222222222222", 1, "x402", "r1",
    );
    await createCompleter({ ledger } as never)(
      { entry, wallet: entry.wallet }, "unknown", 1, "x402", "r1",
    );
    expect((await ledger.listByWallet(entry.wallet))[0]?.state).toBe("failed");
  });

  it("definitive failure still releases the reservation", async () => {
    const ledger = createMemorySpendLedger();
    const entry = await insertReserved(
      ledger, "0x2222222222222222222222222222222222222222", 1, "x402", "r2",
    );
    await createCompleter({ ledger } as never)(
      { entry, wallet: entry.wallet }, false, 1, "x402", "r2",
    );
    expect((await ledger.listByWallet(entry.wallet))[0]?.state).toBe("released");
  });
});
