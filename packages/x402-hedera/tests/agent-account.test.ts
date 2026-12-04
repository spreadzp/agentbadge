import { AccountCreateTransaction } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import { buildHederaAgentAccountTransaction } from "../src/agent-account.js";

describe("buildHederaAgentAccountTransaction", () => {
  it("builds an ECDSA account-create transaction with initial balance", () => {
    const { transaction, privateKey, publicKey } = buildHederaAgentAccountTransaction({
      initialBalanceHbar: 2,
      accountMemo: "x402 test agent",
    });

    expect(transaction).toBeInstanceOf(AccountCreateTransaction);
    expect(privateKey.publicKey.toStringDer()).toBe(publicKey.toStringDer());
    expect(publicKey.toStringDer().length).toBeGreaterThan(20);
  });
});
