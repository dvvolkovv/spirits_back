# Реклама в VK: черновик кампании, подтверждение, запуск и остановка — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** человек разговаривает с агентами, те складывают кампанию в черновик, он
видит её целиком одним экраном и одним нажатием запускает её в VK — или
останавливает.

**Architecture:** продолжение `src/vk-ads-user/`. Клиент VK дорастает до записи
(`POST`, multipart-загрузка, смена состояния). Рядом — своя таблица черновиков:
она источник правды для экрана подтверждения и для аудита, а объекты VK
создаются из неё и только по нажатию человека. Агенты наполняют черновик
инструментом `mcp__linkeon__manage_ad_draft`; инструмента запуска у них нет и
быть не может — запуск приходит отдельной ручкой из кабинета.

**Tech Stack:** NestJS 10, TypeScript, PostgreSQL 16, Jest; фронт — React 18 +
Tailwind (`spirits_front`); релей — `relay-agent/` (свой выкат).

**Spec:** `docs/superpowers/specs/2026-12-17-vk-ads-for-users-design.md`
(особенно §12 — всё, что проверено живыми вызовами 17.12.2026).

**Это второй из трёх планов по спеке.** Первый (подключение кабинета и
статистика) выкачен 17.12.2026. Третий — заявки из лид-форм и цель
«сообщество».

## Global Constraints

- Выкатка — только `bash scripts/deploy.sh`. Ручной `git pull`/`pm2 restart` на сервере запрещён. Правка `relay-agent/` катится отдельно — `bash scripts/deploy-relay.sh <BASE_SHA> <TARGET_SHA>`, опору брать у самого релея (`ssh dv@5.101.115.184 'cd ~/file-agent && git log --oneline -1'`), не из `main`.
- Тяжёлые прогоны (`npx jest`, `tsc`, `pnpm build`) — только на ноде `dv@85.192.61.231`, в клонах `~/ci/`, с `source ~/.nvm/nvm.sh`. Локально не гонять.
- Секреты пользователя не печатать, не логировать и не возвращать наружу. Из клиента VK наружу выходит только `VkAdsError` с кодом причины: у чужого `AxiosError` в `config.data` лежит `client_secret`.
- `src/vk-ads/` и таблицу `vk_ads_stats` не трогать: это наш собственный контур и Виртуальный маркетолог.
- Пользователь — всегда из подписи (JWT или токен хода), никогда из тела запроса и никогда из аргумента модели.
- **Всё создаётся в VK со `status: 'blocked'`.** Единственный переход, который тратит деньги, — `blocked → active`, и он делается отдельным вызовом только из ручки запуска.
- **Потолок денег ставится на стороне VK полем `budget_limit`.** VK запрещает задавать `budget_limit` и `budget_limit_day` одновременно (проверено: `Can't set both budget_limit and budget_limit_day`), поэтому дневного предела не ставим вовсе.
- Лимиты обращений VK строгие и разные по ручкам (объявления — 4 в минуту, группы — 5 в минуту и 300 в час). Сборка кампании — строго последовательная, с паузой между вызовами; параллельных сборок на одного пользователя быть не должно.
- Все новые таблицы создаются миграцией из `onModuleInit` своего модуля — образец `VkAdsAccountService.migrate()`.
- Новая карточка или раздел кабинета — адрес в `src/platform-kb/section-links.ts` И в `spirits_front/src/utils/cabinetSections.ts`, плюс дословно одинаковая таблица «АДРЕСА РАЗДЕЛОВ» в `section-links.spec.ts` и `cabinetSections.test.ts`. Статья справки — в том же изменении.
- Подписи фронта — во всех семи локалях (`ru, en, de, fr, es, pt, zh`), иначе `check-locales` краснеет.
- Сообщения коммитов заканчиваются строкой `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`.
- Suites `*.pg.spec.ts` без `PROVISIONING_PG_URL` пропускаются — проверять, что они PASS, а не skipped.

## Решения исполнителя, принятые до начала работы

Записаны здесь, чтобы исполнитель не переоткрывал их на каждой задаче.

1. **Цель кампании в этом плане одна — «сайт»** (`objective: 'site_conversions'`, пакет `3232`, `autobidding_mode: 'max_goals'`). Сообщество и форма заявки — план 3: первое требует отдельного доступа к её сообществу, второе тянет за собой контур заявок. Поле `objective` в черновике есть с самого начала, чтобы план 3 не переписывал таблицу.
2. **Цели «звонок» не существует** — в каталоге пакетов VK её нет (§12 спеки). На экране она не предлагается, в текстах не упоминается.
3. **Потолок — общая сумма.** Человек подтверждает одну сумму; она уходит в `budget_limit`. На экране прямо сказано: «больше этой суммы не спишется, но деньги могут закончиться раньше срока».
4. **Иконку 256×256 делаем сами** из первого макета (`sharp`, обрезка по центру). Это снимает целый класс отказов VK (`bad_width`/`bad_height`) и не требует от Киры третьего размера. От агента нужен один макет 1080×607 (горизонт) и, по желанию, 607×1080 (вертикаль).
5. **Таргетинг — гео, возраст, пол.** Справочника интересов в API нет (§12), выдумывать его нельзя.
6. **Запуск идемпотентен по черновику:** идентификаторы объектов VK пишутся в черновик по мере создания, повторный запуск ничего не пересоздаёт.
7. **Состояние кампании подтягивает уже существующий часовой тик** (`VkAdsUserStatsService`), а не новый: ещё один опрос VK упёрся бы в те же лимиты.

## Review Focus

Пять мест, где спека молчит, а человек обожжётся. Тест на каждое назван в своей задаче.

1. **Черновик поменялся между показом и нажатием** (агент дописал макет, пока человек читал экран) — запуск обязан отказать, а не запустить другую кампанию. Задачи 3 и 5.
2. **Два нажатия «Запустить» подряд** (двойной клик, повтор из второй вкладки) — кампания создаётся один раз и запускается один раз. Задача 5.
3. **VK отказал на середине сборки** (кончился баланс, не прошла картинка) — в кабинете VK не остаётся висящего мусора, человек видит человеческую фразу, а не `validation_failed`, и может повторить. Задача 5.
4. **«Остановить» нажато, а VK не ответил** — человеку не говорится «остановлено», пока VK не подтвердил; строка остаётся «останавливаем» и повторяется. Задача 5.
5. **Чужой черновик** — ни показать, ни запустить, ни остановить по чужому id нельзя; подмена `userId` в теле не работает. Задачи 3 и 4.

---

### Task 1: Запись в VK — клиент

**Files:**
- Modify: `src/vk-ads-user/vk-ads.client.ts`
- Create: `src/vk-ads-user/vk-ads.client.write.spec.ts`

**Interfaces:**
- Consumes: существующий `VkAdsClient` (конструктор от `VkAdsCreds`, приватные `getToken`/`fetch`), `VkAdsError`.
- Produces:
  - `type VkWriteReason = VkAdsFailureReason | 'no_money' | 'bad_creative' | 'bad_draft' | 'rate_limited'`
  - `VkAdsClient.post<T>(path: string, body: unknown): Promise<T>`
  - `VkAdsClient.upload(file: Buffer, filename: string): Promise<{ id: number }>`
  - `VkAdsClient.registerUrl(url: string): Promise<number>`
  - `VkAdsClient.setStatus(path: string, status: 'active' | 'blocked'): Promise<void>`
  - `vkWriteReason(status: number, body: unknown): VkWriteReason`

Адреса (проверены живыми вызовами, §12 спеки): `POST /urls.json {url}` → `{id}`;
`POST /content/static.json` multipart, поле `file` → `{id, variants}`;
`POST /ad_plans.json` вложенным телом → `{id, campaigns:[{id}]}`;
`POST /ad_plans/<id>.json` частичным телом → `204`.

- [ ] **Step 1: Написать красные тесты** в `vk-ads.client.write.spec.ts` (axios подменён):

```ts
it('post отдаёт тело ответа и шлёт Bearer', …)
it('upload шлёт multipart с полем file и возвращает id', …)
it('на 401 перевыпускает токен ровно один раз и повторяет запрос', …)
it('наружу летит только VkAdsError: ни тела запроса, ни заголовков', …)   // JSON.stringify(e) не содержит секрета
it('vkWriteReason: 429 → rate_limited', …)
it('vkWriteReason: validation_failed про размер картинки → bad_creative', …)   // fields.*.code = bad_width|bad_height|bad_size
it('vkWriteReason: нехватка средств → no_money', …)                            // fields.*.code содержит money|budget|balance
it('vkWriteReason: прочий validation_failed → bad_draft', …)
it('vkWriteReason: 401 → bad_key, 403 → no_rights, 5xx → unavailable', …)
```

- [ ] **Step 2: Прогнать — красные.** `npx jest src/vk-ads-user/vk-ads.client.write.spec.ts --maxWorkers=2` на ноде. Ожидание: FAIL «post is not a function».
- [ ] **Step 3: Дописать клиент.** `post`/`upload`/`registerUrl`/`setStatus` строятся вокруг того же `getToken` и того же разбора ошибок, что и `get`: один перевыпуск токена на 401, наружу — только `VkAdsError`. Для multipart — `FormData` + `Blob` (node 20), без новых зависимостей.
- [ ] **Step 4: Прогнать — зелёные.**
- [ ] **Step 5: Коммит.**

```bash
git add src/vk-ads-user/vk-ads.client.ts src/vk-ads-user/vk-ads.client.write.spec.ts
git commit -m "feat(vk-ads-user): клиент умеет писать в VK — загрузка, создание, смена состояния"
```

---

### Task 2: Черновик кампании — таблица и сервис

**Files:**
- Create: `src/vk-ads-user/migrations/003_vk_ad_drafts.sql`
- Create: `src/vk-ads-user/vk-ad-draft.service.ts`
- Create: `src/vk-ads-user/vk-ad-draft.service.spec.ts`
- Create: `src/vk-ads-user/vk-ad-draft.pg.spec.ts`
- Modify: `src/vk-ads-user/vk-ads-user.module.ts`

**Interfaces:**
- Produces:
  - `type DraftState = 'draft' | 'awaiting' | 'launching' | 'running' | 'stopping' | 'stopped' | 'rejected' | 'failed'`
  - `type AdDraft = { id, userId, state, objective, title, targetUrl, amountRub, dateStart, dateEnd, geoRegions, ageFrom, ageTo, sex, headline, body, cta, creatives, version, confirmedVersion, confirmedAmountRub, confirmedAt, vkPlanId, vkGroupId, vkBannerId, lastReason, updatedAt }`
  - `VkAdDraftService.upsert(userId, patch): Promise<AdDraft>` — создаёт черновик или правит текущий; **любая правка поднимает `version`** и сбрасывает подтверждение
  - `VkAdDraftService.get(userId, id): Promise<AdDraft | null>` — чужой id неотличим от несуществующего (`null`)
  - `VkAdDraftService.list(userId): Promise<AdDraft[]>`
  - `VkAdDraftService.submit(userId, id): Promise<AdDraft>` — `draft → awaiting`, отказ при неполном черновике
  - `VkAdDraftService.confirm(userId, id, version, amountRub): Promise<AdDraft>` — `awaiting → launching`, **атомарно** (`UPDATE … WHERE state='awaiting' AND version=$v`), 0 строк = отказ
  - `VkAdDraftService.setVkIds(id, ids): Promise<void>`
  - `VkAdDraftService.setState(id, state, reason?): Promise<void>`
  - `VkAdDraftService.runningFor(userId): Promise<AdDraft[]>`
  - `VkAdDraftService.migrate(): Promise<void>`

Таблица `vk_ad_drafts`: `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`,
`user_id text NOT NULL`, `state text NOT NULL DEFAULT 'draft'`,
`objective text NOT NULL DEFAULT 'site'`, `title text`, `target_url text`,
`amount_rub integer`, `date_start date`, `date_end date`,
`geo_regions integer[] NOT NULL DEFAULT '{}'`, `age_from integer`, `age_to integer`,
`sex text`, `headline text`, `body text`, `cta text`,
`creatives jsonb NOT NULL DEFAULT '[]'::jsonb`,
`version integer NOT NULL DEFAULT 1`, `confirmed_version integer`,
`confirmed_amount_rub integer`, `confirmed_at timestamptz`,
`vk_plan_id bigint`, `vk_group_id bigint`, `vk_banner_id bigint`,
`last_reason text`, `created_at timestamptz NOT NULL DEFAULT now()`,
`updated_at timestamptz NOT NULL DEFAULT now()`;
индекс по `(user_id, state)`.

- [ ] **Step 1: Написать красные тесты** в `vk-ad-draft.service.spec.ts` (подменённый `pg`):

```ts
it('upsert создаёт черновик в состоянии draft с version 1', …)
it('любая правка поднимает version и стирает подтверждение', …)
it('get по чужому id отдаёт null, как по несуществующему', …)
it('submit отказывает, пока нет ссылки, суммы, заголовка, текста и макета', …)
it('submit переводит draft → awaiting', …)
it('confirm требует ровно ту version, что показали человеку', …)
it('confirm требует ровно ту сумму, что показали человеку', …)
it('confirm из состояния running не проходит', …)
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Написать миграцию и сервис.** `confirm` — один `UPDATE … WHERE id=$1 AND user_id=$2 AND state='awaiting' AND version=$3 AND amount_rub=$4 RETURNING *`: проверка и перевод состояния одним запросом, иначе два нажатия из двух вкладок пройдут оба.
- [ ] **Step 4: Прогнать — зелёные.**
- [ ] **Step 5: Живая база.** В `vk-ad-draft.pg.spec.ts` — те же `confirm` и `upsert` на настоящем Postgres: `version` растёт монотонно, повторный `confirm` даёт 0 строк, `geo_regions` читается массивом чисел. Запуск — как в CLAUDE.md, с одноразовой базой и `PROVISIONING_PG_URL`.
- [ ] **Step 6: Коммит.**

---

### Task 3: Инструмент агентам — наполнение черновика

**Files:**
- Modify: `src/chat/chat-tools.ts`
- Modify: `relay-agent/linkeon-mcp.mjs`
- Create: `src/chat/chat-tools.ad-draft.spec.ts`
- Modify: `src/chat/relay-linkeon-guard.spec.ts`

**Interfaces:**
- Consumes: `VkAdDraftService` (Task 2), `VkAdsAccountService.statusFor`.
- Produces: инструмент `manage_ad_draft` с действиями `show | set | add_creative | submit`.

Аргументы: `action`, плюс для `set` — `title`, `targetUrl`, `amountRub`,
`dateStart`, `dateEnd`, `geo`, `ageFrom`, `ageTo`, `sex`, `headline` (до 40
знаков), `body` (до 90), `cta`; для `add_creative` — `imageUrl` (адрес картинки,
уже сгенерированной `generate_image`/`generate_banner`).
**Действия «запустить» у инструмента нет** — ни под каким именем.

- [ ] **Step 1: Написать красные тесты** в `chat-tools.ad-draft.spec.ts`:

```ts
it('в CHAT_TOOLS нет ни одного инструмента, который запускает рекламу', …)   // имена и описания: /launch|запуст|start_ad/i
it('manage_ad_draft не принимает userId из аргументов', …)
it('set режет заголовок длиннее 40 и текст длиннее 90 знаков', …)
it('submit без подключённого кабинета объясняет, что сначала надо подключить', …)
it('show отдаёт человеку сумму и срок словами, без жаргона', …)
it('add_creative принимает только наш origin, чужой адрес отвергает', …)
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Добавить инструмент** в `CHAT_TOOLS` и ветку в `ChatToolsService.executeTool`.
- [ ] **Step 4: Добавить имя** `mcp__linkeon__manage_ad_draft` в `LINKEON_TOOLS` (`relay-agent/linkeon-mcp.mjs`) и поправить счёт имён в `relay-agent/linkeon-mcp.test.mjs` (11 → 12).
- [ ] **Step 5: Прогнать** `npx jest src/chat/chat-tools.ad-draft.spec.ts src/chat/relay-linkeon-guard.spec.ts` и `node --test relay-agent/linkeon-mcp.test.mjs` — зелёные.
- [ ] **Step 6: Коммит.**

---

### Task 4: Ручки кабинета

**Files:**
- Modify: `src/vk-ads-user/vk-ads-user.controller.ts`
- Create: `src/vk-ads-user/vk-ads-user.controller.drafts.spec.ts`

**Interfaces:**
- Produces:
  - `GET /webhook/vk-ads/drafts` → `{ drafts: AdDraftView[] }`
  - `GET /webhook/vk-ads/drafts/:id` → `AdDraftView` (чужой и несуществующий — 404)
  - `POST /webhook/vk-ads/drafts/:id/launch` `{ version, amountRub }` → `{ state }`
  - `POST /webhook/vk-ads/drafts/:id/stop` → `{ state }`
  - `DELETE /webhook/vk-ads/drafts/:id` → 204 (только из `draft`/`awaiting`/`stopped`/`failed`)

`AdDraftView` — явный перебор полей: ни `user_id`, ни внутренних отметок наружу.

- [ ] **Step 1: Написать красные тесты**:

```ts
it('launch без version и суммы — 400, кампания не создаётся', …)
it('launch с устаревшей version — 409 «черновик изменился», кампания не создаётся', …)
it('launch по чужому черновику — 404, и чужая кампания не трогается', …)
it('launch дважды подряд создаёт кампанию один раз', …)
it('stop по чужому черновику — 404', …)
it('в ответе ручек нет ни ключей, ни user_id', …)
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Написать ручки.** `launch` зовёт `VkAdDraftService.confirm` (атомарный) и только потом `VkAdsLaunchService.launch` (Task 5).
- [ ] **Step 4: Прогнать — зелёные.**
- [ ] **Step 5: Коммит.**

---

### Task 5: Сборка кампании в VK, запуск и остановка

**Files:**
- Create: `src/vk-ads-user/vk-ads-launch.service.ts`
- Create: `src/vk-ads-user/vk-ads-launch.service.spec.ts`
- Modify: `src/vk-ads-user/vk-ads-user-stats.service.ts`
- Modify: `src/vk-ads-user/vk-ads-user-stats.service.spec.ts`

**Interfaces:**
- Consumes: `VkAdsClient` (Task 1), `VkAdDraftService` (Task 2), `VkAdsAccountService.credsFor`.
- Produces:
  - `VkAdsLaunchService.launch(draft: AdDraft): Promise<void>`
  - `VkAdsLaunchService.stop(userId: string, draftId: string): Promise<void>`
  - `VkAdsLaunchService.syncStates(userId: string, client: VkAdsClient): Promise<void>` — зовётся из часового тика

Порядок сборки (каждый шаг пишет свой идентификатор в черновик и при повторе
пропускается): иконка 256×256 из первого макета → загрузка макетов →
`registerUrl` → вложенный `POST /ad_plans.json` со `status: 'blocked'` и
`budget_limit` = подтверждённая сумма → чтение созданного обратно → и только
потом `setStatus('active')`.

- [ ] **Step 1: Написать красные тесты**:

```ts
it('всё создаётся на паузе, active ставится отдельным и последним вызовом', …)
it('budget_limit равен подтверждённой сумме, budget_limit_day не передаётся вовсе', …)
it('повторный launch не создаёт второй кампании: идентификаторы уже в черновике', …)
it('отказ VK на середине оставляет состояние failed и человеческую причину', …)
it('отказ VK после создания плана не оставляет план в active', …)
it('stop переводит в stopping, и только ответ VK — в stopped', …)
it('иконка 256x256 делается из первого макета, а не требуется от агента', …)
it('между вызовами создания выдерживается пауза — лимит VK 4 в минуту', …)
it('syncStates снимает в stopped кампанию, остановленную в самом VK', …)
it('syncStates переводит в rejected объявление с moderation_status = banned', …)
```

- [ ] **Step 2: Прогнать — красные.**
- [ ] **Step 3: Написать сервис.**
- [ ] **Step 4: Встроить `syncStates` в часовой тик** `VkAdsUserStatsService` — после разбора статистики, в том же проходе по пользователям, под тем же advisory lock.
- [ ] **Step 5: Прогнать — зелёные.**
- [ ] **Step 6: Коммит.**

---

### Task 6: Отключение кабинета и удаление аккаунта при живой кампании

**Files:**
- Modify: `src/vk-ads-user/vk-ads-user.controller.ts`
- Modify: `src/vk-ads-user/vk-ads-account-deletion.adapter.ts`
- Modify: `src/vk-ads-user/vk-ads-account-deletion.adapter.spec.ts`
- Create: `src/vk-ads-user/vk-ads-disconnect.spec.ts`

- [ ] **Step 1: Написать красные тесты**:

```ts
it('DELETE /account при идущей кампании — 409 и предложение остановить и отключить', …)
it('DELETE /account?stopRunning=1 останавливает кампании, потом стирает ключи', …)
it('если VK не ответил на остановку, ключи НЕ стираются', …)      // иначе кампания крутится, а мы слепы
it('удаление аккаунта останавливает кампании в той же фазе, где стопы', …)
it('отозванный ключ: отключение проходит, человеку сказано про кабинет VK', …)
```

- [ ] **Step 2–4: Прогнать красные → написать → зелёные.**
- [ ] **Step 5: Коммит.**

---

### Task 7: Экран подтверждения и список кампаний

**Files:**
- Modify: `spirits_front/src/components/ads/UserAdsView.tsx`
- Create: `spirits_front/src/components/ads/AdDraftCard.tsx`
- Create: `spirits_front/src/components/ads/AdDraftCard.test.tsx`
- Modify: `spirits_front/src/components/ads/UserAdsView.test.tsx`
- Modify: все семь `spirits_front/src/i18n/locales/*.json`

Экран подтверждения одной страницей, без рекламного жаргона: что запускаем,
кому показываем, где и сколько дней, **сколько максимум спишется**, макет и
текст как они будут выглядеть. Там же — три обязательные фразы (решение
владельца в §5 спеки): за текст и картинку отвечает рекламодатель; реклама
проходит модерацию VK и может быть отклонена; запуск тратит ваши деньги.
Кнопка «Запустить» шлёт `version` и `amountRub` ровно те, что нарисованы.

- [ ] **Step 1: Написать красные тесты** в `AdDraftCard.test.tsx`:

```ts
it('показывает сумму, срок, гео и возраст словами', …)
it('три обязательные фразы на экране до нажатия', …)
it('кнопка шлёт ту же version и ту же сумму, что нарисованы', …)
it('во время запуска кнопка заблокирована — второй раз не нажать', …)
it('ответ 409 «черновик изменился» объясняется человеком, экран перечитывается', …)
it('у идущей кампании есть «Остановить», и после ответа сервера состояние меняется', …)
it('ни одного рекламного термина: CTR, CPC, CPM, таргетинг, бид', …)
```

- [ ] **Step 2–4: Прогнать красные → написать → зелёные** (`npx vitest run` по этим файлам локально допустим, полный прогон — на ноде).
- [ ] **Step 5: Подписи во всех семи локалях** + `pnpm test` на ноде (сторож `check-locales`).
- [ ] **Step 6: Коммит.**

---

### Task 8: Справка платформы

**Files:**
- Modify: `src/platform-kb/articles/ads.ts`
- Modify: `src/platform-kb/label-keys.json`
- Modify: `src/platform-kb/labels.generated.ts` (через `node scripts/sync-kb-labels.mjs ../spirits_front`)
- Modify: `src/platform-kb/kb.spec.ts`

Статья дополняется разделами «Как собрать кампанию» (разговор с агентами),
«Что происходит при запуске» и «Как остановить». **Запуск рекламы больше не
значится в «Чего нельзя»** — там остаётся только то, чего мы действительно не
делаем: не тратим её деньги без нажатия, не видим её записи и выручку, не
отзываем доступ за неё.

- [ ] **Step 1: Поправить статью и сторожа тем.**
- [ ] **Step 2: Пересобрать подписи** и прогнать `npx jest src/platform-kb` на ноде.
- [ ] **Step 3: Коммит.**

---

### Task 9: Живая проверка на кабинете владельца

Выполняется **после выката** и в этом порядке. Первые четыре шага денег не
тратят.

- [x] **Step 1: Черновик глазами агента.** Поговорить с Александрой и Кирой на тестовом аккаунте, довести черновик до состояния «ждёт подтверждения», убедиться, что экран показывает ровно то, что сложил агент.
- [x] **Step 2: Заслон.** Повторить `POST /drafts/:id/launch` со старой `version` — 409; с чужим id — 404; без суммы — 400. Убедиться по `ad_plans.json`, что ни одной кампании при этом не создалось.
- [x] **Step 3: Сборка на паузе.** Запустить черновик с минимальной суммой и датой старта **завтра**: кампания создаётся, в VK лежит `status: blocked`, `delivery: not_delivering`, объявление ушло на модерацию. Денег не тратит — проверено на разведке.
- [x] **Step 4: Остановка.** Нажать «Остановить» — план возвращается в `blocked`, экран это показывает.
- [x] **Step 5: Один настоящий запуск.** ⚠️ **Тратит деньги владельца.** Сумму и день согласовать с владельцем отдельно, до нажатия. Запустить на согласованную сумму с датой старта «сегодня», дождаться первых показов, остановить, сверить списание в кабинете VK с тем, что показал наш экран.
- [x] **Step 6: Записать результат** в журнал исполнения и в `CLAUDE.md`, если вскрылось что-то, чего в плане не было.

Все шаги выполнены 21.12.2026 на кабинете владельца, результат — §13 спеки:
запуск работает целиком, 72 279 показов и 177 кликов за 236,66 ₽, баланс сошёлся
до копейки. Там же записан главный урок: статистика VK запаздывает на часы, и на
поиске несуществующей причины «нет показов» ушло полдня. Дефект «экран отстаёт
от собственного действия», найденный на шаге 4, починен 22.12.2026.
