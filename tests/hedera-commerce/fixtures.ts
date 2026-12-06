import type { HederaPaymentEvidence } from "../../src/server/lib/hedera-commerce/evidence";

export function rowToEvidenceFixture(): HederaPaymentEvidence {
  return {
    network: "hedera:testnet",
    settleTxId: "0.0.7162784@1796323456.322164856",
    payerAccountId: "0.0.9735035",
    payTo: "0.0.5266613",
    asset: "0.0.0",
    amountAtomic: "100000",
    skuId: "hedera:ping-paid",
    offerId: null,
    requestHash: "0".repeat(64),
    requirements: {
      scheme: "exact",
      network: "hedera:testnet",
      asset: "0.0.0",
      amount: "100000",
      payTo: "0.0.5266613",
    },
    state: "uncertain",
    proofStatus: "provider_reported",
    verificationAttempts: 0,
    nextVerifyAtMs: 0,
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}
