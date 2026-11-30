# Dogfood 245 — supply-chain процесс целиком через runtime (SLICE-245-8)

Дата: 2026-11-30 · Среда: `wt-epic-245` worktree, `InMemoryJournalStore` +
`InMemoryEconLedgerStore` + `InMemoryHopExecutor` (chain seam —
детерминированные jobId). Драйвер: `tests/process-runtime/e2e.test.ts`
(10 кейсов, vitest). Все шаги прогоняются через `dispatch(ExecutionCommand)`
— ни одного прямого вызова доменных функций в e2e-ногах.

Workflow: `offer → [accept-i → handoff-i → gate-i → settle-i → verify-i] ×N`
(линейный DAG; `gate-i` = `system.gate` stub → RELEASE).

## S-R1 happy — 3-hop lifecycle, replay-паритет

- `offer` → DONE, 3 jobId возвращены адаптером.
- 15 legs (5×3) → все DONE; `getProcess` → `COMPLETED`.
- Ledger event kinds: `[work_offer, (work_accept, handoff, pay, verify)×3]`
  — **идентично** прямому `makeChain({hops:3, lifecycle:"verified"})` на
  независимом ledger. Replay-паритет доказан: бизнес-состояние из ledger
  совпадает с direct lifecycle 1:1; журнал в сравнении не участвует (ADR-03).

## S-R2 durable wait — system.wait внутри процесса

- `wait-0` (`until=T+60s`) → DEFERRED → журнал PENDING+scheduledAt.
- Попытка `settle-0` до wake → `DENIED` (kernel ordering — шаг не current).
- `T+61s` → `sweepOnce` → row DONE → `settle-0`+`verify-0` → `COMPLETED`.
- Полный цикл без рестарта процесса — wake пришёл из журнала.

## S-R3 timeout — terminal `system.timeout`

- `watchdog` (terminal step, `deadline=T+30s`) → armed PENDING.
- `T+31s` → sweep → `FAILED STEP_TIMEOUT` (нет timeout-path continuation);
  `lastError` в журнале несёт причину; инстанс → `FAILED`.

## S-R4 concurrency — два инстанса

- `proc-a`/`proc-b` параллельно (`Promise.all`) на разных shipmentId.
- Оба `COMPLETED`; каждый shipment stream = ровно свои 5 events —
  cross-talk отсутствует (withProcessLock сериализует per-instance).

## S-R5 crash-recovery — zombie lease

- settle-0: insert+claim с уже-просроченным lease (эмуляция краха после
  claim, до complete) → sweep leg2 → `recovered` (reschedule attempt+1,
  backoff 5s), НЕ исполнен.
- `T+6s` → sweep → `resumeCommand` → executor → `DONE`; ровно один `pay`
  в ledger; далее `verify-0` → `COMPLETED`.

## Negative set

| Кейс | Результат |
|---|---|
| `supply-chain.nonexistent` stepType | `DENIED EXECUTOR_UNRESOLVED` |
| Команда на COMPLETED-инстанс | `DENIED INSTANCE_NOT_ACTIVE` |
| Дубль commandId | `DONE replayed` — повторного ledger-записи нет |
| Циклическая workflow | `registerDefinition` → `{ok:false}` |
| Команда на несуществующий инстанс | `DENIED INSTANCE_NOT_FOUND` |

## Replay-паритет (ADR-03)

Бизнес-состояние читается ТОЛЬКО из ledger: `shipmentState` по e2e-
shipment равно `makeChain` baseline по kind-последовательности (13
events). Журнал (`ExecutionJournalEntry`) — технический слой и в replay
не входит.

## Итог

S-R1..S-R5 + 5 negative-кейсов green; 204/204 общий suite
(process-runtime + supply-chain regression + ops route). tsc+eslint
clean. Коммит `feat(245-8)`.
