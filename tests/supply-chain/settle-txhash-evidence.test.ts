/** SLICE-234-50: recovered settlement evidence must reach the local pay leg —
 *  a crash-window no-op is not complete proof unless the executor's chain-derived
 *  txHash is persisted on the convergence event. */
import { describe, expect, it } from "vitest";

import { settleHop } from "../../src/server/lib/econ-ledger/supply-chain/shipment";
import { InMemoryHopExecutor } from "../../src/server/lib/econ-ledger/supply-chain/executor";
import type { HopJobExecutor } from "../../src/server/lib/econ-ledger/supply-chain/types";
import { makeChain } from "./helpers/chain-fixture";

const TX_HASH = `0x${"cd".repeat(32)}` as `0x${string}`;
const CLIENT = `0x${"aa".repeat(20)}` as `0x${string}`;

describe("settle txHash evidence propagation", () => {
  it("writes the executor-supplied chain evidence reference into the pay payload", async () => {
    const base = new InMemoryHopExecutor();
    const executor: HopJobExecutor = {
      createJob: (spec) => base.createJob(spec),
      settle: async () => ({ txHash: TX_HASH }),
    };
    const chain = await makeChain({
      shipmentId: `shp-tx-evidence-${Date.now()}`,
      lifecycle: "settled",
      executor,
      hops: [{
        receiver: `0x${"11".repeat(20)}` as `0x${string}`,
        amountUsdc: "10",
        skipSettle: true,
      }],
    });

    await settleHop(
      chain.shipmentId,
      0,
      "10",
      CLIENT,
      chain.receivers[0]!,
      chain.deps,
    );

    const state = await chain.state();
    const pay = state.events.find((e) =>
      e.kind === "pay" &&
      typeof e.payload === "object" &&
      e.payload !== null &&
      (e.payload as { hopIndex?: number }).hopIndex === 0,
    );
    expect(pay?.payload).toMatchObject({ jobId: chain.jobId(0), txHash: TX_HASH });
  });
});
