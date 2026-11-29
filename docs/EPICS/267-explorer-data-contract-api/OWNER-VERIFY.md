# OWNER-VERIFY — EPIC-267 Explorer Data Contract & Public API

**Gate r3**: «API v1 безопасно отображает один реальный
shipment-процесс с canonical timeline, экономикой и evidence
metadata» — ручная приёмка эпика.

## Как прогонять

```bash
# prod (после деплоя поверхности)
./scripts/verify-epic-267.sh prod

# local (dev-server + local Postgres; сначала seed):
SC_DOGFOOD_DB=1 bun scripts/supply-chain-dogfood.mts --dry-run \
  --shipment-id=dogfood-1794151620383
PORT=4021 bun src/server/index.ts &   # или bun run dev
./scripts/verify-epic-267.sh local
```

Seed пишет канонические события shipment'а в
DATABASE_URL-backed ledger тем же sourceId, что опубликован в
реестре — registry-entry резолвится без правок.

## Чеклист приёмки

### Поверхность и конфигурация
- [x] `GET /api/explorer/worlds` → 200, `live-world` присутствует,
      `snapshot.snapshotVersion = registry:<sha256>` — конфиг-чтение
      версионируется реестром, не timestamp'ом.
- [x] `GET /worlds/live-world` → 200, `mapIds` = [pof-map,
      dev-pipeline-map] — Live World не смешивает домены в одной сцене.
- [x] `GET /maps/pof-map` → 200, `coordinateSpace.type = SCHEMATIC`,
      `servedSourceTypes = ["shipment"]`.

### Реальный shipment (гейт r3)
- [x] `GET /maps/pof-map/processes` — карточка
      `dogfood-1794151620383` в опубликованном списке.
- [x] `GET /processes/dogfood-1794151620383` → 200:
  - `reality=PHYSICAL`, `environment=TESTNET`, `operatingMode=LIVE`
  - `status="completed"` — verbatim источника, не нормализовано
  - `trust` типизирован: `provenanceStatus=ASSERTED`,
    `verificationStatus=ADVISORY_ONLY` — честно: advisory-флаги
    не притворяются verdict'ом
  - `timeline` 13 записей с ordinals, `steps` 3 hops `hop:0..2`
  - `snapshot.snapshotVersion = ledger:117`,
    `appliedThroughSeq=117`, `consistency=CONSISTENT`
- [x] `GET /processes/:id/timeline?limit=3` → ≤3 записей + `nextCursor`
      — ordinal-пагинация работает.

### Whitelist / privacy (AUDIT-267-05)
- [x] В ответах нет ключей `uri|jobId|correlationId|escrowState|
      sessionRef|operatorNote|payload|internalRef` — ни на detail,
      ни на demo-task.
- [x] Evidence несёт `type+hash+issuer+verdict+issuedAt+verifyUrl` —
      `uri`/контента нет структурно.
- [x] Participant labels = публичные agent-identity (githubIdentity),
      не персональные данные.

### Visibility (реестр реально ограничивает)
- [x] `shp-never-registered` → 404 `{error.code:"NOT_FOUND"}` —
      не опубликован = не существует для клиента.
- [x] `shp-explorer-withdrawn` → 404 `{error.code:"PROCESS_HIDDEN"}` —
      withdrawal-entry в registry-data.ts (visible:false) проверяет
      hidden-путь вживую; отличие от NOT_FOUND раскрывает только
      membership в публичном реестре.

### Второй источник (process-demo-task)
- [ ] prod: `GET /processes/10d70100-85f7-4ad2-a042-22cc65c36c18` →
      200, `reality=DIGITAL`, типизированный `verificationStatus`,
      `snapshot = pdemo:<content-hash>`, whitelist чист.
  local: SKIP — PD_SHOWCASE_TASK_ID живёт в prod demo-DB.

### Кэш
- [x] `ETag` на `/worlds`; `If-None-Match` → 304.

## Результат прогона

**local** (2026-11-30, seed: dry-run dogfood → local Postgres 5335,
server на worktree HEAD `c8f4971c` — чужой EPIC-237 WIP ломал boot
основного worktree, своя проверка изолирована):
**25 PASS / 0 FAIL / 1 SKIP** (SKIP = demo-task, требует prod-DB).

**prod** (2026-11-30): поверхность не задеплоена — `/api/explorer/worlds`
→ 404, скрипт честно фейлит первый же чек. Формальное закрытие r3
требует деплоя main на agentbadge.xyz.

## Подпись

- [ ] Owner sign-off: ______________ дата ______
  (после зелёного `prod`-прогона — деплой включает чужую EPIC-237
  работу, решение о деплое за владельцем)
