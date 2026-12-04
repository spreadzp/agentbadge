# @agentbadge/x402-hedera

Typed Hedera x402 integration for Hono services and payer agents, built as a thin adapter over `@x402/*` packages and Blocky402-compatible facilitators.

**Workspace package — not yet published to npm.**

## Status

Hedera testnet-first. The package exposes:

- `createHederaX402` — configured resource server + Hono middleware factory
- `hederaPaymentMiddleware` — direct middleware factory
- `blocky402Facilitator` — facilitator client factory
- `createHederaPayerClient` — x402 payer client with explicit HBAR spend controls
- `wrapFetchWithHederaPayment` — payment-enabled fetch wrapper
- `@agentbadge/x402-hedera/agent-account` — onboarding helper for ECDSA agent accounts

The package does not know about AgentBadge databases, evidence tables, usage records, HCS audit, or other application internals. Applications should use lifecycle hooks to persist their own evidence.

## Minimal server shape

```ts
import { createHederaX402 } from "@agentbadge/x402-hedera";

const x402 = await createHederaX402({
  network: "hedera:testnet",
  payTo: "0.0.5266613",
  asset: "0.0.0",
});

app.use(x402.middleware({
  "GET /paid": {
    accepts: [{
      scheme: "exact",
      network: "hedera:testnet",
      payTo: "0.0.5266613",
      price: { asset: "0.0.0", amount: "100000" },
    }],
    description: "Paid endpoint",
    mimeType: "application/json",
  },
}));
```

## Security notes

Testnet-only for the hackathon reference deployment. Payer private keys belong only in payer-runner environment variables. Never place payer keys in browser bundles, public repos, logs, or server envs unless the server itself is intentionally the payer.
