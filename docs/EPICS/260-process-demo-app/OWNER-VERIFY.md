# OWNER-VERIFY — EPIC-260 Process Demo App

Проверка «внешним глазом» за ~10 минут. Без кредов — только публичные
артефакты. Автоматический прогон: `./scripts/verify-epic-260.sh prod`.

## Что проверяем

Один канонический прогон: задача → депозит в эскроу → работа агента →
PR → CI → ревью → трёхфакторный вердикт → выплата USDC.

## Ручной сценарий

### 1. Витрина

Открыть **https://demo.agentbadge.xyz** (Next.js на Vercel, данные —
живые из прода, не фикстуры). Ожидаем: карточка задачи
«Add smoke-run marker file to the demo repo», статус **SETTLED**.

### 2. Сырой контракт

`curl -s https://agentbadge.xyz/api/demo/showcase | jq .showcase`

- `canonical: true` — задача запинена через `PD_SHOWCASE_TASK_ID`
- `view.verification.decision: ACCEPTED`,
  `reasonCodes: ["THREE_FACTOR_APPROVED"]`
- `factors`: `reviewerVerdict APPROVED`, `ciVerdict PASSED`,
  `verifierOutcome APPROVE`
- `signature: 0x…`, `signer: 0x13B7…5aEc` — EIP-712 подпись вердикта

### 3. GitHub-артефакты

- Репо: https://github.com/david241212/agentbadge-demo-work
- **PR #1** — ветка `pd/12ac2459-…`, headSha `740cafbd`
- Checks: GitHub Actions `check_run` success на том же sha
- Review: `buidl25` → **APPROVED** на headSha

Всё это лежит в `view.verification.snapshot` (prNumber, headSha,
baseSha) — сверить глазами с GitHub.

### 4. Деньги (чейн — источник истины)

Эскроу `0x497f496b838065b368f53ef1918910c498f51b69`, Arc **testnet**
chain 5042002, explorer https://explorer.testnet.arc.io.

| Событие | Tx | Ожидание |
|---|---|---|
| coder deposit | `0x45d83298…fb46` | 15 USDC в холд |
| reviewer deposit | `0xe961d0dc…d752` | 5 USDC в холд |
| coder release | `0xe0458ffb…387a` | → `0xF53D…BBcF` |
| reviewer release | `0xc31ec39d…78fc` | → `0x017c…F8f7` |

В `view.settlement.obligations[]` обе строки `CONFIRMED`,
`escrowState: released`, `releaseTxHash` непустой.
`view.economics`: `settled=20`, `actualPaid=20`, `delta=0`.

### 5. Негативный контракт

`curl -X POST https://agentbadge.xyz/webhooks/github -d '{}'`
→ `401 BAD_SIGNATURE` (вебхук без HMAC не принимается).

## Честные SKIP'ы

- **vitrine** — если `demo.agentbadge.xyz` ещё не резолвится у вашего
  провайдера DNS (TTL), проверка пропускается; сайт проверяем по
  Vercel-домену деплоя.
- **provider launch / agent chat** — требует живого шима + кредов;
  операторская часть, покрыта S10-PROD-RUNBOOK.
- **`--with-mutations`** — только burst-429 (rate-limiter evidence);
  сознательно нет «создать тестовую задачу» — это мутирует прод-леджер.

## Известные оговорки (не баги, а контекст)

- `obligations[].status` был `PENDING_ON_CHAIN` пока tx-хэши не
  забэкфиллились — Arc RPC глотает ответ на broadcast («already
  known»). Reconcile-роут `POST …/reconcile` пересчитал статус в
  CONFIRMED из чейн-фактов — механизм отработал штатно.
- `agent-registrations.json` машинно-локален: каждый деплой/рестарт
  стирает файл → seed-процедура в ранбуке §6.
- 2 агента, операторская оркестрация, testnet-деньги — по дизайну;
  marketplace/claim-протокол — EPIC-261.
