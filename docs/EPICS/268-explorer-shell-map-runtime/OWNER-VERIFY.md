# OWNER-VERIFY — EPIC-268 Explorer Shell & Map Runtime

**Gate r3**: «Read-only Next.js explorer — shell, bounded proxy,
map canvas, detail/timeline/replay, trust chrome — честно показывает
реальные 268 API-данные; каждый honesty-инвариант проверен» —
ручная приёмка эпика.

## Как прогонять

```bash
# prod upstream (agentbadge.xyz), server :5567
cd hackathon/server/explorer
NODE_OPTIONS='--dns-result-order=ipv4first --no-network-family-autoselection' \
  NEXT_PUBLIC_EXPLORER_API=https://agentbadge.xyz \
  bunx next start -p 5567 &
cd ..
./scripts/verify-epic-268.sh prod
```

NODE_OPTIONS обязателен: upstream резолвится только в IPv4, а
undici-autoselect на этой машине идёт по мёртвому IPv6 и не
откатывается (EINVAL). Без флагов SSR-fetch'и отвалятся.

## Чеклист приёмки

### Shell & world index
- [x] `GET /` → world index, `live-world` карточка, mode словом
      (`LIVE`), ссылки на опубликованные карты (`/maps/pof-map`).
- [x] skip-to-content ссылка → `#main` на всех страницах.
- [x] Chrome (title/footer) не заявляет верификацию — claims об
      aggregate verification отсутствуют; upstream-данные verbatim.

### Trust banner — всегда виден, никогда не подавлен
- [x] На map/detail surface баннер монтируется `role="note"` + named
      landmark ("Trust markers"), **sticky** — ускроллить нельзя (M-3).
- [x] Чипы = реально наблюдаемые оси (PHYSICAL/TESTNET/LIVE на prod);
      пересчитываются per-poll — нет данных → UNKNOWN, спор → MIXED
      (H-3). FIXTURE-данные → FIXTURE DATA + headline + REFERENCE-
      полоса (H-1, derive от адаптера, не manifest-only).
- [x] Object surfaces показывают provenance/verification **verbatim**
      per-object (G53): `ASSERTED` / `ADVISORY_ONLY` на shipment —
      advisory не притворяется verdict'ом.

### Map mount (reference map — полный pipeline)
- [x] `/maps/reference-map` → честная fixture-сцена: authored nodes
      через `builtin:fixture` адаптер, sourceRef `{type:"fixture"}`,
      REFERENCE-полоса + "not a live process" — постоянная маркировка
      вне package-контента (пакет не может её подавить, G59).
- [x] `servedSourceTypes` заявлены, mount path disclosed verbatim.

### Object selection → detail surface
- [x] `/maps/pof-map`: entity list под канвасом — всегда видимый
      text-эквивалент (G44), `open detail → /processes/<id>` на
      `proc:` entities. Фильтры dim-не-remove (M-2) + "N of M" счётчик.
- [x] `/processes/dogfood-1794151620383` — единая поверхность:
  - viewMode-чип resolve'ится worlds→maps→servedSourceTypes → `LIVE`
    (H-2); неоднозначность → "unspecified", не поддельный LIVE
  - Steps verbatim: 3 hops `hop:0..2`, participants + evidence
    (hash/issuer verbatim, TESTNET sentinel `0x0000…` как есть)
  - Trust badge per step из canonical полей — не агрегируется
  - Advisory flags → человеческие объяснения (tempViolation/
    gpsAnomaly/counterpartyIssued), unknown → generic honest copy

### Timeline & replay — презентация, не пересчёт
- [x] Timeline region labeled, ordinal-ordered (declared ordinal —
      пропуски в prod ordinals обработаны: курсор по index).
- [x] Replay: play/pause/scrub 1×/2×/4×, состояние на seq=N
      детерминировано из canonical timeline (G23), coverage =
      подтверждённый префикс; никаких platform-событий и пересчёта
      вердиктов. Timeline↔canvas sync — не-покрытые сущности dim
      (alpha, never hide).

### Mount refusal — заметен, не молчит
- [x] `/maps/<unknown>` → MAP_NOT_FOUND screen `role="alert"`.
- [x] Prototype-key mapIds (`constructor`, `__proto__`, `toString`,
      `hasOwnProperty`) → refusal — lookups prototype-safe (M-4).
- [x] Несуществующий process → NOT_FOUND screen.

### Keyboard & a11y
- [x] Полный флоу без мыши: `/` → карта → entity list (link) → detail
      → timeline events (`go to event N of M`) → replay controls.
- [x] Статусы = глиф+слово (`statusMark`), не только цвет;
      `aria-current` на позиции timeline, `aria-live` на selection.
- [x] Canvas `role="img"` + `aria-describedby` → текстовая
      альтернатива (entity list / canonical timeline).

### Proxy hardening (M-6)
- [x] Allow-list `worlds|maps|processes` — `/admin`, `/internal/state`,
      `/../x`, `/%2e%2e/`, `/./` → 404; POST → 405.
- [x] `nosniff` pinned, header whitelist, set-cookie не релеится,
      ETag → 304 passthrough; нет утечки upstream headers наружу.

## Результат прогона

**prod** (server :5567, upstream `https://agentbadge.xyz`, build
после `connection()`-фикса — все data-роуты `◐ Partial Prerender`):
**55 PASS / 0 FAIL / 0 SKIP**.

Примечание: прогон поймал реальный баг — `/` был `○ Static`, и
build-time upstream failure (env не задан при build) запёкся в
статический HTML навсегда (`cache:"no-store"` не спасает — try/catch
внутри глотает bailout). Фикс: `await connection()` в data-фетчащих
компонентах — единственный легальный request-time API в
Cache Components режиме (`dynamic` запрещён nextConfig'ом).

Второй ложноположительный найден прогоном: чек «no verification
claims» матчил `description` самого world'а (upstream-данные
verbatim) — scope чека сужен до shell chrome (title/footer).

## Подпись

- [ ] Owner sign-off: **spreadzp** — дата ____________
  (прогон зелёный: 55 PASS / 0 FAIL / 0 SKIP на prod)
