# EPIC-245 production verification — devin-verify-245

**Date:** 2026-12-01 · **Verifier:** local agent session (self-verification) · **Status:** cloud-Devin re-run PENDING (org quota `out_of_quota` at dispatch time — re-dispatch when billing resets; task file: `info/devin-verify-245-task.txt`)

**Object:** live 1-hop supply-chain process `sc:shp-dogfood245-2` driven end-to-end through the process runtime on the production machine (arc-testnet, chainId 5042002). Settle tx `0x96dc77bbf7bb318ab8eb4e8b07ee99e507ad4c115b296feeb74707cbed4a52eb` (block 75102886), escrow job 70 on ref contract `0x0049e5362736c933055e502b3cf3ba90cc0bf6a0`.

## Checklist

1. **Onchain escrow truth — PASS.** `getJob(70)` on the ref contract: `status=3 (Completed)`, `budget=10000` micro-USDC (0.01), client=`0xc9fA59e889c25b7f0b9494ed5c6bC62fe7EcCC56` (ops), provider=`0x0566F874e6F4C5D7A1C4271DEfeEe27DbE900938`. Settle tx receipt: `status=success`, 7 logs incl. USDC token + ref contract events. Independently re-read via public RPC `rpc.blockdaemon.testnet.arc.io`.
2. **Payment conservation — PASS.** USDC transfers inside the settle tx: `0.0097` to provider + `0.0003` protocol fee (`0xcdd23d10…`, the deployer/fee recipient) = exactly 0.01 escrowed. Native-mirror events confirm the same amounts in 18-dec representation. Provider balance delta over the run: 0.050000 → 0.055015 (+0.01 payment − ~0.005 gas for setBudget+submit). No third-party funds involved — all roles are operator-controlled EOAs.
3. **Contour isolation — PASS.** Venue contour unchanged: prod `ARC_NETWORK=mainnet` untouched, executor ran on an independent `PROCESS_SC_*` config (chainId 5042002 enforced at boot, RPC never inherited from `ARC_RPC_URL`). Job 70 exists only on testnet; mainnet venue operations unaffected (prod healthy through 3 deploys). Artefact: jobId 69 (status=Open, budget=0, unfunded) remains onchain from the first run that exposed the rpc-contour bug — documented, costs nothing.
4. **Code spot-checks — PASS** (branch main, merge `94dac32d`+):
   - a. `src/server/wiring/sc-executor-wire.ts` — wire-time throw when any two roles share an EOA; evaluator signs via explicit `PROCESS_SC_EVALUATOR_KEY` (sendAsAccount), never venue role resolution.
   - b. `src/config/env/process-runtime.ts` — `PROCESS_SC_EXECUTOR_ENABLED` requires chainId 5042002, both SC keys (boot errors otherwise), rpc defaults to blockdaemon-testnet, never inherits `ARC_RPC_URL`.
   - c. `src/server/lib/venue/chain.ts` — `resolveVenueNetwork("testnet")` ignores `ARC_RPC_URL` when override is explicit (the dogfood-found fix).
   - d. `src/server/lib/process-runtime/adapters/supply-chain.ts` — money fields plan-derived (`shipmentState`), never caller payload; `SC_EXECUTOR_UNCONFIGURED` fail-closed when executor absent.
5. **Feature-flag bypass — PASS.** `src/server/wiring/background.ts` gates the whole runtime (sweeper, executor registration) on `config.processRuntime?.enabled`; prod machines carry no `PROCESS_RUNTIME_ENABLED` — the runtime is inert in the server process. The dogfood driver passed config inline in its own ssh process — zero server-contour impact. 404s on ops routes confirm no public surface change.
6. **Journal durability contract — PASS.** `packages/database` execution journal (`20261129T2242_execution_journal` migration applied at deploy #1 release_command): occurrences monotonic per pid enforced in `InMemoryJournalStore`/SQL store alike, payload byte-capped (UTF-8 measured, R8 fix). Live proof: instance `sc:shp-dogfood245-2` + full command history persisted in prod DB and re-readable after the driver process exited (status probe).
7. **Production health — PASS.** `https://agentbadge.xyz/health` → 200; `/.well-known/agent-card.json` serves the manifest JSON; 3 rolling deploys (images …JCH2 → …NRS → final) all healthy on both machines (ams+fra).
8. **Ops route auth — PASS.** `GET /api/v1/process/sc:shp-dogfood245-2` and `POST …/steps/settle/retry` without credentials → 404 (existence hidden, `operatorAuth` gate at `src/server/routes/ops/process.ts` — the route wires `getPrincipal` before any handler). No unauthenticated journal access.

## Items not cloud-verifiable (need cloud re-run for independence)

- Items 4a–d, 5, 6 are self-reviewed citations — independent eyes should re-read the same files.
- Prod DB contents (journal rows) are not publicly readable by design; evidence above comes from the operator side. A cloud verifier can only probe the public/auth-gated surface.

## Bugs found during the dogfood itself (both fixed before the green run)

1. **rpc contour pollution** — receipt reads went to the ambient mainnet endpoint while writes went to testnet ("mined without JobCreated log", jobId 69 artefact). Fixed in `c5b65616` (override ignores `ARC_RPC_URL`; one endpoint for read+write).
2. **flycast pg transient connect drops** — driver crashes on first connect; handled by idempotent retry wrapper (exit-1-only), leverage of the runtime's reconcile-by-design semantics.

**VERDICT: PASS (self-verification) — pending independent cloud re-run when org quota resets.**
