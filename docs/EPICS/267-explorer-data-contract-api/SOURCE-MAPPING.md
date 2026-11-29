# SOURCE-MAPPING — canonical read-models → Explorer contract

SLICE-267-01 (D-266-1/2/23/25/26/42). Два canonical источника процессов,
оба live на проде с 29.11.2026:

| Источник | Canonical read | Код |
|---|---|---|
| `shipment` | `ShipmentReplayResponse` = `GET /api/ledger/shipments/:id` | `src/server/lib/econ-ledger/supply-chain/replay-types.ts` |
| `process-demo-task` | `DemoShowcaseView.view` (`DemoTaskView`) = `GET /api/demo/showcase` (+ `/api/demo/tasks/:id`) | `src/server/lib/process-demo/read-model-contracts.ts` |

Принцип: общие понятия обоих источников мапятся в одни и те же поля
контракта (тест шва для будущей семьи 244–251). Адаптер (267-04)
трансформирует — НЕ пересчитывает status/verdict/economics (G51);
verbatim source-native значения не фабрикуются.

## Идентичность и оси

| Contract | shipment | process-demo-task |
|---|---|---|
| `processId` | `shipmentId` | `taskId` |
| `sourceRef.type` | `"shipment"` | `"process-demo-task"` |
| `sourceRef.id` | `shipmentId` | `taskId` |
| `reality` | `PHYSICAL` — процесс заявляет физическую цепочку custody | `DIGITAL` — работа цифровая (код/ревью); DIGITAL задействован как значение оси, не как realm (D-266-1) |
| `environment` | константа источника v1 = `TESTNET` — chain, где живут jobId/txHash (Arc/Hedera testnet); replay-ответ environment не несёт → adapter config, не выдумка per-event | константа источника v1 = `TESTNET` — escrow chainId (Arc testnet) |
| `operatingMode` | `LIVE` — реальный прогон, не симуляция | `LIVE` — реальный escrow/settlement на testnet |
| `domain?` | `SUPPLY_CHAIN` | `DIGITAL_SERVICE` (опционально, D-266-42; v1 не фильтрует) |
| `status` | `status` verbatim (`offered`/`in_progress`/`completed`/`disputed`) — open string, без нормализации | task rollup `status` verbatim — open string |

## TrustMetadata (object-scope, D-266-26)

| Contract | shipment | process-demo-task |
|---|---|---|
| `provenanceStatus` | `ASSERTED` — roles/evidence self-declared (`*AssertedBy`), статусы lifted from canonical slots (REPLAY_LIMITS) | `MIXED` — settlement CONFIRMED chain-verified, execution/evidence asserted; `SOURCE_VERIFIED` только при reconcile.ok=true |
| `verificationStatus` | `ADVISORY_ONLY` («evidence is advisory — not verified»); `disputed` (fail verdict на hop) → step-level `REJECTED`, иначе не вердикт | `verification.state` 1:1: `pending`→`PENDING`, `hold`→`PENDING`, `accepted`→`ACCEPTED`, `rejected`→`REJECTED`; `verificationDetail` = decision verbatim (`ACCEPTED`/`REJECTED`/`HOLD` + reasonCodes) |

`reality`/`environment`/`operatingMode`/`sourceRef` в TrustMetadata
дублируют process-level — object-scope требует их на каждом объекте
(процесс/событие/evidence), не единый «зелёный» статус (G53).

## Timeline

| Contract `ExplorerTimelineEntry` | shipment `ReplayTimelineEntry` | demo `DemoTimelineItem` |
|---|---|---|
| `ordinal` | `seq` (per-stream) | array index (нет seq — честно) |
| `kind` | `kind` verbatim — open | `kind` verbatim — open (closed enum источника проходит как opaque) |
| `ts` | `ts` (ISO) | `new Date(at).toISOString()` — конверсия представления, не фабрикация |
| `stepRef` | `hopIndex` → `"hop:<index>"` при наличии | `iteration`/`role` → `"execution:<id>:iter:<n>"` при разрешимости |
| `producer` | — (нет поля; не выдумывать) | `source` verbatim (`operator`/`agent`/`github`/`chain`/`system`) — уже neutral vocab |
| `reality?` | — | — (per-step override зарезервирован, D-266-42; наследует process-level) |
| `detail` | — | `detail` passthrough — whitelist решает поля на API-слое (267-03) |

## Steps (унифицированная ступень процесса)

`ExplorerStep` покрывает hop у shipment и execution/obligation у demo-task.
`stepId` = canonical ref (`hop:<index>` | `execution:<executionId>` |
`obligation:<role>`), НЕ новый доменный ID.

| Contract | shipment hop | demo execution | demo obligation |
|---|---|---|---|
| `kind` | `"hop"` | `"execution"` | `"obligation"` |
| `status` | hop `status` (`offered`/`handed_off`/`paid`/`verified`) | execution `state` | obligation `status` (SETTLEMENT_STATUSES verbatim — CONFIRMED/INCONSISTENT/…) |
| `label` | `roles.*.label` курируемые | `role` (`coder`/`reviewer`) | `role` |
| `participants` | `roles{custodian,operator,device,sensor}` → `{slot,address,type,label}` (asserted — см. provenance) | `{slot:role, agentId, label:githubIdentity?, address:wallet}` | `{slot:role}` + wallet из bound execution |
| `evidence` | hop `evidence[]` → ExplorerEvidenceRef | evidence timeline items (`kind:"evidence"`) — type/hash из detail | — |
| `provenance.assertedBy` | `rolesAssertedBy`/`evidenceAssertedBy` | execution `agentId` (asserted identity) | — |
| `advisoryFlags` | true-флаги verbatim: `tempViolation`/`fakeSensor`/`missingEvidence`/`gpsAnomaly`/`disputed`/`counterpartyIssued` — прокидываются как есть (G75), adapter не интерпретирует | нет canonical flags → `[]`, не фабриковать | settlement `INCONSISTENT` ≠ advisory flag — это status verbatim |

`position` на step — заполняет map-адаптер (268/270) из curated scene
config; v1 контракт поле держит, источник его не даёт (G35 — без
выдуманных координат).

## Economics (D-266-12: obligation amount, paid, settlement status, public tx)

| Contract `ExplorerObligation` | shipment hop | demo obligation |
|---|---|---|
| `id` | `hop:<index>` | `jobRef` (public correlation id, D-260-12) |
| `role` | `roles.custodian.label`? — нет: role = hop receiver-side slot; честно `null`/отсутствует → `receiver` address в participants | `role` (`coder`/`reviewer`) |
| `amount`/`currency` | `amountUsdc` / `"USDC"` | `amount` / `currency` |
| `status` | hop `status` verbatim (`paid` = settle-факт) | obligation `status` verbatim (CONFIRMED/INCONSISTENT/…) |
| `txRefs` | `{settle: txHash}` при наличии | `{deposit, release, reclaim}` — только присутствующие |
| `condition` | — | `condition` verbatim (`FINAL_ACCEPTANCE`/`REVIEW_COMPLETED`) |

`ExplorerEconomics.totals`: shipment → `outstanding = aggregate.outstandingUsdc`,
`completedPct` → в `metrics` (open record). demo → `settled = economics.settled`,
`outstanding = escrowed − settled − refunded` НЕ вычислять — брать
`economics` verbatim в `metrics` (escrowed/settled/refunded/actualPaid/
deltaPct/budgetSignal; tokens НЕ деньги — отдельный `metrics.tokens`).

## Evidence metadata (D-266-10/11 whitelist)

| Contract `ExplorerEvidenceRef` | shipment `ReplayEvidenceRef` | demo |
|---|---|---|
| `type` | `type` (open) | `detail.eventKind`/`conclusion` → open string |
| `hash` | `hash` (hex32) | `detail.commitSha`/`headSha`/`signature` — как есть (не hex32-нормировать чужой формат — open string) |
| `issuedAt` | — (replay не несёт ts на ref — честно отсутствует) | timeline `at` → ISO |
| `issuer` | `issuer{type,label?}` — asserted | `source` → `issuer.type` |
| `verdict` | нет вердикта на evidence → отсутствует; hop `disputed` → step.advisoryFlags, не сюда | verification `state`/`decision` на verdict-evidence |
| `issuerIsParty`/`issuerIsCounterparty` | `issuerIsHopParty`/`issuerIsCounterparty` verbatim | — |
| `synthetic` | `issuer.type==="device"` НЕ означает synthetic — поле выставляется только для SYNTHETIC_SENSOR participant-конвенции (D-266-33) | `false`/отсутствует |
| `verifyUrl` | — (v1: нет public-verification link — честно отсутствует) | txHashes → explorer-URL формирует API-слой из chain config, не adapter |

Приватное по D-266-10 и потому ОТСУТСТВУЕТ в контракте структурно
(не «поле, но скрытое»): `uri`/content evidence, session internals,
binding-сырьё, operator principals (assignedBy/decidedBy/recordedBy —
они уже не сериализуются read-model'ю), env/config.

## SnapshotMeta / consistency

| Contract | shipment | process-demo-task |
|---|---|---|
| `snapshotVersion` | `ledger:<W>` — W = max(ledgerSeq) на момент сборки (D-266-31) | `pdemo:<computedAtMs>` — ledgerSeq нет; честный version token, НЕ фабрикация watermark |
| `appliedThroughSeq` | max `ledgerSeq` покрытых reads (bounded `seq ≤ W`) | — (нет seq) |
| `generatedAt` | сборка снапшота | `meta.computedAtMs` → ISO |
| `consistency` | `CONSISTENT` только при полном coverage `applied_through_seq ≥ W`; иначе `DEGRADED` (G69/G70) | `DEGRADED` при obligation `INCONSISTENT` или settlement.state `inconsistent`; reconcile.ok=false → `DEGRADED`; `CONSISTENT` только при подтверждённом reconcile, не «по умолчанию» |

## Limits (D-215-3 паттерн — honest limits всегда непусты)

- shipment → `limits[]` verbatim из replay-ответа.
- process-demo-task → контрактный минимум: `["settlement is escrow-fact, not real-world delivery proof", "verification is acceptance verdict, not code audit"]` + reconcile-derived при INCONSISTENT.

## Открытые пункты (закрыты здесь, зафиксировать в decisions)

- `sourceRef.type` — open string на read (lenient); closed set
  `EXPLORER_SOURCE_TYPES = ["shipment","process-demo-task"]` для
  dispatch адаптера и registry `sourceType` (тот же vocab — без второго
  перечисления SHIPMENT/PROCESS_DEMO_TASK).
- `status` ExplorerProcess — verbatim open string; нормализация в
  phase — работа map-адаптера 268/270, не контракта.
- `environment` — source-level константа v1 (chain settlement);
  per-event override, когда canonical данные его понесут.
