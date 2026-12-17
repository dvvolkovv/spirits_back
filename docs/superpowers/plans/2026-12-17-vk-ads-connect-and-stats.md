# Реклама в VK: подключение кабинета и своя статистика — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** пользователь подключает свой рекламный кабинет VK ключом своего
приложения и видит в кабинете Linkeon цифры по своим кампаниям.

**Architecture:** новый модуль `src/vk-ads-user/` рядом с существующим
`src/vk-ads/` (тот остаётся нетронутым — это наш собственный контур и
Виртуальный маркетолог). Ключи пользователя лежат зашифрованными в своей
таблице, доступ к VK идёт через вынесенный клиент, который умеет работать от
любой пары учётных данных. Записи в VK в этом плане нет вовсе — только чтение.

**Tech Stack:** NestJS 10, TypeScript, PostgreSQL 16, Jest; фронт — React 18 +
Tailwind (`spirits_front`).

**Spec:** `docs/superpowers/specs/2026-12-17-vk-ads-for-users-design.md`

**Это первый из трёх планов по спеке.** Следующие пишутся после него:
- **План 2 — черновик, подтверждение, запуск и остановка** (§3.4–3.6, §5, §6.2–6.5 спеки): запись в VK, инструменты агентам, экран подтверждения.
- **План 3 — заявки из лид-форм** (§6.7 спеки): забрать лиды из VK и показать человеку.
Порядок задан спекой (§10): самое опасное — последним, на уже проверенном основании.

## Global Constraints

- Выкатка — только `bash scripts/deploy.sh`. Ручной `git pull`/`pm2 restart` на сервере запрещён.
- Тяжёлые прогоны (`npx jest`, `tsc`) — только на ноде `dv@85.192.61.231`, в клоне `~/ci/spirits_back`, с `source ~/.nvm/nvm.sh`. Локально не гонять.
- Секреты пользователя не печатать, не логировать и не возвращать наружу: ни в ответах ручек, ни в контекст модели. Наружу — только «подключено / не подключено», имя кабинета и время последней проверки.
- `src/vk-ads/` и таблицу `vk_ads_stats` не трогать: на них стоит Виртуальный маркетолог и наша собственная атрибуция.
- Ключ пользователя — та же пара, что в таблице `ai_profiles_consolidated.user_id`, то есть ровно то, что кладёт в `request.user.userId` `JwtGuard` (`src/common/guards/jwt.guard.ts:32`). Ни телефон, ни `user_id.id` отдельно не вводить.
- Шифрование — существующий `SecretsService` (`src/products/secrets.service.ts`), ключ `PRODUCT_SECRETS_KEY`, в AAD идёт строка `vk-ads:<userId>`: один ключ на два домена, AAD их разделяет.
- Все новые таблицы создаются миграцией из `onModuleInit` модуля — образец `ContextResetModule` (`src/chat/context-reset/context-reset.module.ts`).
- Новый раздел кабинета обязывает к трём вещам в одном изменении: статья в `src/platform-kb/articles/`, адрес в `src/platform-kb/section-links.ts` И в `spirits_front/src/utils/cabinetSections.ts`, плюс дословно одинаковая таблица «АДРЕСА РАЗДЕЛОВ» в `section-links.spec.ts` и `cabinetSections.test.ts`.
- Сообщения коммитов заканчиваются строкой `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`.
- Suites `*.pg.spec.ts` без `PROVISIONING_PG_URL` пропускаются — проверять, что они PASS, а не skipped.

## Review Focus

Пять мест, где спека молчит, а человек обожжётся. Тест на каждое назван в своей задаче.

1. **Ключ не принят VK** (опечатка, отозванное приложение) — человек видит «VK не принял ключ», а не стек и не «ошибка 401». Задача 3.
2. **Ключ принят, но прав на чтение нет** — отличается от «ключ неверный» и говорится отдельно. Задача 3.
3. **VK отвечает 429 или 5xx во время опроса** — тик не падает, не затирает прежние цифры и не шлёт алерт на каждую попытку. Задача 4.
4. **Два подключённых пользователя** — цифры одного не видны другому ни при каком запросе; подмена `userId` в теле запроса не работает. Задачи 3 и 4.
5. **Человек удалил аккаунт** — ключи и цифры исчезают вместе с ним, а не остаются сиротами. Задача 6.

---

### Task 1: Хранилище подключённого кабинета

**Files:**
- Create: `src/vk-ads-user/migrations/001_vk_ads_accounts.sql`
- Create: `src/vk-ads-user/vk-ads-account.service.ts`
- Create: `src/vk-ads-user/vk-ads-user.module.ts`
- Test: `src/vk-ads-user/vk-ads-account.service.spec.ts`

**Interfaces:**
- Consumes: `SecretsService.encrypt(secrets: Record<string,string>, aad: string): Buffer` и `.decrypt(box: Buffer, aad: string): Record<string,string>` из `src/products/secrets.service.ts`.
- Produces:
  - `type VkAdsCreds = { clientId: string; clientSecret: string }`
  - `VkAdsAccountService.save(userId: string, creds: VkAdsCreds, cabinetName: string | null): Promise<void>`
  - `VkAdsAccountService.credsFor(userId: string): Promise<VkAdsCreds | null>`
  - `VkAdsAccountService.statusFor(userId: string): Promise<{ connected: boolean; cabinetName: string | null; checkedAt: string | null; lastReason: VkAdsFailureReason | null }>`
  - `VkAdsAccountService.markChecked(userId: string, ok: boolean, error: string | null): Promise<void>`
  - `VkAdsAccountService.forget(userId: string): Promise<void>`
  - `VkAdsAccountService.connectedUserIds(): Promise<string[]>`
  - `VkAdsAccountService.migrate(): Promise<void>`

Таблица `vk_ads_accounts`: `user_id text PRIMARY KEY`, `secrets_encrypted bytea NOT NULL`, `cabinet_name text`, `checked_at timestamptz`, `last_error text`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.

- [ ] **Step 1: Написать красные тесты** в `vk-ads-account.service.spec.ts` с поддельным `pg` и настоящим `SecretsService` (`PRODUCT_SECRETS_KEY` — 64 hex-знака в тесте):

```ts
it('сохранённые ключи читаются обратно', …)                       // save → credsFor вернул ту же пару
it('в базу уходит шифртекст, а не ключ', …)                        // в параметрах запроса нет clientSecret подстрокой
it('чужой AAD не расшифровывается', …)                             // decrypt(box, 'vk-ads:other') бросает
it('statusFor без строки — connected:false, без полей', …)
it('statusFor не отдаёт ни clientId, ни clientSecret', …)           // Object.values(status) не содержит секрета
it('forget стирает строку', …)
it('connectedUserIds отдаёт только подключённых', …)
```

- [ ] **Step 2: Прогнать — красные.** `ssh dv@85.192.61.231 'cd ~/ci/spirits_back && source ~/.nvm/nvm.sh && npx jest src/vk-ads-user --maxWorkers=2'` → FAIL «Cannot find module».
- [ ] **Step 3: Написать миграцию и сервис** с сигнатурами из блока Interfaces. `migrate()` читает `.sql` рядом и исполняет — как `ChatContextResetService.migrate`.
- [ ] **Step 4: Создать модуль** `VkAdsUserModule implements OnModuleInit`, в `onModuleInit` — `migrate()`; подключить в `app.module.ts`.
- [ ] **Step 5: Прогнать — зелёные.**
- [ ] **Step 6: Мутация.** Подменить AAD на константу (`'vk-ads'` без userId) → тест «чужой AAD» обязан покраснеть. Вернуть.
- [ ] **Step 7: Коммит.** `feat(vk-ads-user): хранилище подключённого рекламного кабинета`

---

### Task 2: Клиент VK от имени произвольного кабинета

**Files:**
- Create: `src/vk-ads-user/vk-ads.client.ts`
- Test: `src/vk-ads-user/vk-ads.client.spec.ts`

**Interfaces:**
- Produces:
  - `class VkAdsClient { constructor(creds: VkAdsCreds) }`
  - `.get<T>(path: string): Promise<T>` — `path` относительный, базовый адрес `https://ads.vk.com/api/v2`
  - `.verify(): Promise<{ ok: true; cabinetName: string | null } | { ok: false; reason: 'bad_key' | 'no_rights' | 'unavailable' }>`
  - `export function vkErrorReason(status: number, body: unknown): 'bad_key' | 'no_rights' | 'unavailable'`

Токен выпускается `POST /oauth2/token.json` с `grant_type=client_credentials`, кэшируется в памяти экземпляра на 23 часа и перевыпускается один раз при 401 — как в `src/vk-ads/vk-ads.service.ts:107-131`, но без обращения к `process.env`.

- [ ] **Step 1: Красные тесты** (axios замокан):

```ts
it('токен выпускается один раз на несколько запросов', …)
it('401 — перевыпуск токена и один повтор, не больше', …)
it('verify на живом ответе отдаёт ok и имя кабинета', …)
it('verify при неверных ключах — bad_key', …)          // token.json отвечает 400 invalid_client
it('verify при 403 на чтении — no_rights', …)
it('verify при 500 и таймауте — unavailable', …)
it('ключи не попадают в текстброшенной ошибки', …)
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Реализовать `VkAdsClient` и `vkErrorReason`.**
- [ ] **Step 4: Прогнать — зелёные.**
- [ ] **Step 5: Коммит.** `feat(vk-ads-user): клиент VK, работающий от ключей пользователя`

---

### Task 3: Ручки подключения кабинета

**Files:**
- Create: `src/vk-ads-user/vk-ads-user.controller.ts`
- Modify: `src/vk-ads-user/vk-ads-user.module.ts`
- Test: `src/vk-ads-user/vk-ads-user.controller.spec.ts`

**Interfaces:**
- Consumes: `VkAdsAccountService` (задача 1), `VkAdsClient` (задача 2).
- Produces (все под `JwtGuard`, пользователь — из токена, аргумента `userId` нет):
  - `POST /webhook/vk-ads/connect` `{ clientId, clientSecret }` → `200 { connected: true, cabinetName }` | `400 { error: 'bad_key' | 'no_rights' | 'unavailable', message }`
  - `GET  /webhook/vk-ads/account` → `{ connected, cabinetName, checkedAt, lastReason }`
  - `DELETE /webhook/vk-ads/account` → `204`

Тексты ошибок человеку (ровно эти строки):
- `bad_key` — «VK не принял этот ключ. Проверьте, что скопировали client_id и client_secret целиком и из того же приложения.»
- `no_rights` — «Ключ принят, но у него нет доступа к статистике кабинета. Проверьте права приложения в кабинете VK.»
- `unavailable` — «VK сейчас не отвечает. Попробуйте ещё раз через несколько минут.»

- [ ] **Step 1: Красные тесты:**

```ts
it('connect проверяет ключ живым вызовом и только потом сохраняет', …)  // verify упал → save не звался
it('connect с неверным ключом — 400 bad_key и человеческий текст', …)
it('connect без прав — 400 no_rights', …)
it('VK не отвечает — 400 unavailable, прежнее подключение не стёрто', …)
it('account не отдаёт секреты', …)
it('DELETE забывает кабинет и отвечает 204', …)
it('userId берётся из токена, а не из тела', …)                          // body.userId чужого игнорируется
it('без токена — 401', …)
it('ответ DELETE не обещает отзыв доступа в VK', …)   // в теле и текстах нет «доступ отозван»
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Реализовать контроллер**; зарегистрировать в модуле.
- [ ] **Step 4: Прогнать — зелёные.**
- [ ] **Step 5: Мутация.** Поменять порядок — сохранять до `verify()` → тест «проверяет и только потом сохраняет» обязан покраснеть. Вернуть.
- [ ] **Step 6: Коммит.** `feat(vk-ads-user): подключение и отключение рекламного кабинета`

---

### Task 4: Своя статистика по кампаниям пользователя

**Files:**
- Create: `src/vk-ads-user/migrations/002_vk_user_ads_stats.sql`
- Create: `src/vk-ads-user/vk-ads-user-stats.service.ts`
- Test: `src/vk-ads-user/vk-ads-user-stats.service.spec.ts`
- Test: `src/vk-ads-user/vk-ads-user-stats.pg.spec.ts`

**Interfaces:**
- Consumes: `VkAdsAccountService.connectedUserIds`, `.credsFor`, `.markChecked`; `VkAdsClient.get`.
- Produces:
  - `VkAdsUserStatsService.refreshFor(userId: string): Promise<{ stored: number } | { error: 'bad_key' | 'no_rights' | 'unavailable' }>`
  - `VkAdsUserStatsService.dashboardFor(userId: string, windowDays = 30): Promise<UserAdsDashboard>`
  - `@Cron('0 7 * * * *')` `hourly(): Promise<void>` — обходит `connectedUserIds()`, по одному, ошибки не роняют обход.
  - `type UserAdsDashboard = { campaigns: Array<{ planId: number; name: string; state: string; shows: number; clicks: number; spent: number; ctr: number | null; cpc: number | null; banners: Array<{ bannerId: number; name: string; state: string; shows: number; clicks: number; spent: number }> }>; totals: { shows: number; clicks: number; spent: number }; updatedAt: string | null }`

Таблица `vk_user_ads_stats`: `user_id text NOT NULL`, `date date NOT NULL`, `banner_id bigint NOT NULL`, `ad_plan_id bigint`, `shows integer NOT NULL DEFAULT 0`, `clicks integer NOT NULL DEFAULT 0`, `spent numeric(12,2) NOT NULL DEFAULT 0`, `fetched_at timestamptz NOT NULL DEFAULT now()`, `PRIMARY KEY (user_id, date, banner_id)`. Отдельная от `vk_ads_stats` намеренно: та — наш контур.

⚠️ **Поправка к плану, 17.12.2026 (дефект плана, найден исполнителем).** Перечисленных колонок мало: `dashboardFor` обязан отдавать имена и состояния кампаний и объявлений, а в `vk_user_ads_stats` их негде хранить. Рядом заводится вторая таблица `vk_user_ads_meta`, которую заполняет тот же часовой проход. Ходить в VK на каждое открытие экрана — нельзя: экран ломался бы ровно тогда, когда VK отказывает, а это худший момент, чтобы остаться без цифр.

Состояния кампании и объявления считать теми же правилами, что `planState`/`bannerState` в `src/vk-ads/vk-ads.service.ts:238-251` (там же — что `status = 'blocked'` означает «на паузе»).

- [ ] **Step 1: Красные тесты** (`.spec.ts`, VK замокан):

```ts
it('refreshFor складывает цифры с user_id владельца', …)
it('429 от VK — вернулся unavailable, прежние строки на месте', …)
it('5xx и таймаут — то же самое, обход не падает', …)
it('часовой тик с двумя подключёнными: сбой первого не мешает второму', …)
it('dashboardFor отдаёт только свои кампании', …)                 // в базе строки двух user_id
it('пустой кабинет — campaigns:[] и updatedAt:null, без падения', …)
```

- [ ] **Step 2: Красный тест на живой базе** (`.pg.spec.ts`): `dashboardFor` на настоящем Postgres с посеянными строками двух пользователей возвращает только свои и правильно складывает `spent`.
- [ ] **Step 3: Прогнать оба — красные.**
- [ ] **Step 4: Реализовать миграцию и сервис.**
- [ ] **Step 5: Прогнать — зелёные**, причём `.pg.spec.ts` именно PASS, а не skipped (нужен `PROVISIONING_PG_URL`, рецепт — в `CLAUDE.md`).
- [ ] **Step 6: Мутация.** Убрать `user_id` из `WHERE` в `dashboardFor` → тест «только свои кампании» обязан покраснеть. Вернуть.
- [ ] **Step 7: Коммит.** `feat(vk-ads-user): почасовая выгрузка статистики кабинета пользователя`

---

### Task 5: Раздел «Реклама» в кабинете

**Files:**
- Create: `spirits_front/src/components/ads/UserAdsView.tsx`
- Modify: `spirits_front/src/utils/cabinetSections.ts`
- Modify: `spirits_front/src/utils/cabinetSections.test.ts`
- Create: `src/platform-kb/articles/ads.ts`
- Modify: `src/platform-kb/articles/index.ts`, `src/platform-kb/section-links.ts`, `src/platform-kb/section-links.spec.ts`, `src/platform-kb/kb.spec.ts`
- Modify: `src/vk-ads-user/vk-ads-user.controller.ts` (добавить `GET /webhook/vk-ads/dashboard`)

**Interfaces:**
- Consumes: `GET /webhook/vk-ads/account`, `POST /webhook/vk-ads/connect`, `DELETE /webhook/vk-ads/account` (задача 3), `GET /webhook/vk-ads/dashboard` → `UserAdsDashboard` (задача 4).
- Produces: адрес раздела `https://my.linkeon.io/ads` в обеих таблицах «АДРЕСА РАЗДЕЛОВ».

Экран: не подключён — форма с двумя полями и пошаговой подсказкой «как получить ключ»; подключён — имя кабинета, время последней проверки, кнопка «Отключить», список кампаний с показами, кликами, CTR, CPC и расходом. Рекламного жаргона в подписях нет.

⚠️ **Обязательный текст у кнопки «Отключить»** (спека §5, решение владельца о
модели доступа): «Отключение удалит ключ у нас. Сам ключ останется рабочим,
пока вы не удалите приложение в своём кабинете VK» — и ссылка на то место в VK,
где это делается. Без этой фразы задача не принимается: иначе человек считает,
что отозвал доступ, а он не отозван.

ℹ️ Запрета «не отключаться, пока крутится кампания» здесь нет намеренно: в этом
плане мы кампаний не запускаем. Запрет вводится планом 2 вместе с запуском.

- [ ] **Step 1: Красный тест** `cabinetSections.test.ts`: адрес `/ads` есть в таблице и открывает раздел «Реклама».
- [ ] **Step 2: Красный тест** `section-links.spec.ts`: та же строка дословно есть на бэке; `kb.spec.ts` — тема `ads` в `SPEC_TOPICS`.
- [ ] **Step 3: Прогнать — красные.**
- [ ] **Step 4: Добавить адрес в обе таблицы и статью** `articles/ads.ts` — как подключить кабинет и что видно. ⚠️ Про запуск рекламы НЕ обещать ничего, даже в будущем времени: запуска в этом плане нет, а статью цитируют ассистенты через `linkeon_help`, и на вопрос «можете запустить мне рекламу?» фраза про подтверждение прочтётся как «да, можем». Писать так: «Запускать рекламу и тратить ваш бюджет Linkeon не умеет: раздел только показывает цифры». Плюс сторож в спеке, запрещающий обещание запуска в статье `ads`, пока запуска нет.
- [ ] **Step 5: Собрать подписи** — `node scripts/sync-kb-labels.mjs <путь к spirits_front>`, проверить дифф `labels.generated.ts`.
- [ ] **Step 6: Написать `UserAdsView.tsx`** и подключить по адресу `/ads`.
- [ ] **Step 7: Прогнать — зелёные** (бэк и фронт).
- [ ] **Step 8: Коммит.** `feat(vk-ads-user): раздел «Реклама» в кабинете и статья справки`

---

### Task 6: Удаление аккаунта уносит ключи и цифры

**Files:**
- Create: `src/vk-ads-user/vk-ads-account-deletion.adapter.ts`
- Modify: `src/account-deletion/` — регистрация адаптера рядом с существующими
- Test: `src/vk-ads-user/vk-ads-account-deletion.adapter.spec.ts`

**Interfaces:**
- Consumes: `VkAdsAccountService.forget`.
- Produces: шаг `vk-ads.purge` в конвейере удаления — стирает строку `vk_ads_accounts` и все строки `vk_user_ads_stats` этого пользователя.

- [ ] **Step 1: Красные тесты:**

```ts
it('purge стирает ключи и статистику этого пользователя', …)
it('чужие строки не трогает', …)
it('повторный purge не падает', …)
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Реализовать адаптер** по образцу `src/support/support-account-deletion.adapter.ts` и зарегистрировать.
- [ ] **Step 4: Прогнать — зелёные.**
- [ ] **Step 5: Коммит.** `feat(vk-ads-user): удаление аккаунта уносит рекламный кабинет`

---

### Task 7: Выкатка и живая проверка

- [ ] **Step 1: Полный прогон на ноде** — `npx jest src/vk-ads-user src/platform-kb --maxWorkers=2`, зелено.
- [ ] **Step 2: Выкатка** — `bash scripts/deploy.sh` **с ноды** (браузерный слой смоука гоняется с машины, которая запустила выкат; медленный канал красит прод-смоук и откатывает здоровый релиз).
- [ ] **Step 3: Живая проверка на проде** ключами владельца из `vk.ads.txt`: подключить кабинет, дождаться тика, увидеть кампании в разделе, отключить. Ключи вводить на сервере, в чат и в логи не выводить.
- [ ] **Step 3а: Дешёвый живой выстрел по маршруту.** `curl -o /dev/null -w '%{http_code}' -X POST https://test.linkeon.io/webhook/vk-ads/connect` обязан дать **401**, а не 404 и не 500: юнит-тесты доказывают, что гард навешан и отказывает, но не доказывают, что маршрут поднялся по этому адресу. Опечатка в префиксе иначе останется незамеченной — 404 тоже «не 200».
- [ ] **Step 4: Проверить, что наш контур цел** — админская вкладка «Реклама» и Виртуальный маркетолог отдают то же, что до выката.
- [ ] **Step 5: Коммит заметки в спеку** о фактическом поведении VK, если оно разошлось с документацией.
