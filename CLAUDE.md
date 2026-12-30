# My.Linkeon (b.linkeon.io)

## 🤖 Автономия Claude

**Действовать самостоятельно, без уточнения**:
- Код, рефакторинг, баг-фиксы, тесты, деплой через `scripts/deploy.sh`.
- Бэклог: `list / get / update / comment` на `/webhook/admin/backlog`; перевод задач в `in_progress` / `done` с автоматической пометкой в комменте.
- Admin auth: брать refresh-token из `5.45.115.22:/var/lib/synthetic/admin-state.json` (sudo cat), обменивать на access. SMS-церемонию запускать только когда refresh протух.
- Внутренние дизайн-решения, у которых есть явная рекомендация — выбирать её, рационал писать в commit message или в коммент к задаче, а не спрашивать.
- Собственное расписание (Cron / wakeup) без согласования каждого тика.

**Уточнять обязательно**:
- Платные внешние интеграции (новые API-аккаунты, повышение лимитов).
- Изменения биллинга / прайсинга для пользователей.
- Публикация наружу с именем клиента (поддержка — если задача уже на Claude, без спроса; новые external-каналы — спрашивать).
- Force-push, удаление данных / таблиц / веток.
- Дизайн-решения 50/50, где у Claude нет явной рекомендации.

**Дефолт при неопределённости**: обратимые действия (локальные правки, тесты, дев-сервер) — делать; необратимые (отправка наружу, money flow, удаление) — спрашивать.

> ## ⚠️ DEPLOY POLICY — ЧИТАТЬ ПЕРВЫМ
>
> **Единственный способ выкатить изменения — `bash ~/Downloads/spirits_back/scripts/deploy.sh`.**
> Это касается ЛЮБОГО Claude Code-агента, работающего в этих репозиториях (`spirits_back`, `spirits_front`), включая параллельные сессии у других людей.
>
> Пайплайн идёт **только из git** через `test.linkeon.io → smoke → my.linkeon.io → smoke`. Прод не трогается, пока test красный.
>
> **🚫 ЗАПРЕЩЕНО** (даже как «быстрый фикс», «один маленький патч», «smoke потом прогоним»):
> - `ssh ... git pull && pm2 restart` вручную
> - `rsync` фронта с локалки на прод
> - Любая правка файлов на сервере через `ssh` / редактор
> - Запуск `npm/pnpm build` напрямую на проде в обход скрипта
> - Деплой только на прод без прохождения test (кроме явного `PROD_ONLY=1` hotfix-сценария — и только после согласования с владельцем)
>
> **Почему так жёстко** ([подробности ниже](#почему-git-а-не-rsync)): rsync уже несколько раз сносил `.env` / `public/agent-avatars/` / `worker/.env`, выпиливая SMSAERO / OPENAI / ANTHROPIC / MCP_SECRET / NEO4J_* / KLING / PEXELS. Ручной `git pull` мимо `deploy.sh` пропускает smoke и роняет прод, не упав на test.
>
> Если `deploy.sh` сломан и ничего не катится — **сначала чинить скрипт**, а не обходить его руками. См. [«Break-glass recovery»](#break-glass-recovery-только-если-deploysh-сам-сломан) ниже — это аварийная процедура, не способ доставки изменений.

## ⚠️ Концепция продукта первична

Решения об **ассистансе, профиле, приватности и о том, что уходит с устройства**, принимаются
по концепции, а не по текущему коду:
`~/projects/texts/cases/my.linkeon/linkeon_launcher/docs/superpowers/specs/2026-08-04-launcher-assistant-concept-design.md`
(§2.5 — что и как уходит в облако; два тира и выбор пользователя на каждое использование).

Перед таким решением — **открыть и прочитать** нужный раздел. Память о концепции ≠ концепция.
Каждая спека обязана содержать раздел «Соответствие концепции». Расхождение — либо ошибка
решения, либо концепцию правим осознанно с владельцем; молча разойтись нельзя.

## Обзор
Платформа для поиска единомышленников. NestJS бэкенд + React фронтенд.

## Окружение (единая среда)

- **URL:** https://my.linkeon.io
- **Сервер:** `ssh dvolkov@212.113.106.202` (порт 22)
- **БД:** PostgreSQL local (`linkeon`, порт 5433)
- **Neo4j:** Docker local (`bolt://localhost:7687`)
- **PM2:** `linkeon-api` (port 3001)
- **Статика фронта:** `/home/dvolkov/spirits_front/`
- Staging (`b.linkeon.io`) упразднён — всё гоняется на prod. Для безопасного тестирования использовать test-аккаунты ниже и `DEBUG_SMS_CODES=true`.

## Репозитории

| Компонент | GitHub | Локальный путь |
|-----------|--------|----------------|
| Бэкенд (NestJS) | git@github.com:dvvolkovv/spirits_back.git | `~/Downloads/spirits_back/` |
| Фронтенд (React) | git@github.com:dvvolkovv/spirits.git | `~/Downloads/spirits_front/` |

## Стек
- **Backend:** NestJS 10, TypeScript, PostgreSQL 16, Redis, Neo4j (Docker), PM2
- **Frontend:** React 18, TypeScript, Vite 5, Tailwind CSS, pnpm
- **Auth:** JWT HS256 (access 2h, refresh 30d), SMS OTP через SMS Aero
- **AI:** Claude через OAuth (Claude Max subscription, credentials в `~/.claude/.credentials.json` на сервере) — все LLM-консьюмеры (Маша, support, tasks-extractor, scan-document, search/compat, neo4j, profile-compaction, Юля, остальные агенты через `r.linkeon.io`). OpenAI/OpenRouter (`gpt-4o-mini`) — fallback в neo4j/profile-compaction. **ANTHROPIC_API_KEY больше не используется** — если случится OAuth-сбой, чинить через `claude auth login` на сервере, не через возврат API-ключа.
- **Payments:** YooKassa
- **Storage:** Локальные файлы (avatars, images) через Nginx /static/

## ⚙️ Сборки и тесты — на тестовой ноде, не на маке

**Решение владельца (15.08.2026): мак не тянет.** Локально гонять `npm test`, `npx jest`, `tsc --noEmit`, `pnpm build` — нельзя: прогоны упираются в таймауты и съедают машину. Всё тяжёлое уезжает на `dv@85.192.61.231` (4 ядра, 7 ГБ, ~90 ГБ свободно).

Это про **прогоны**, а не про доставку. Деплой по-прежнему только через `scripts/deploy.sh` — см. секцию ниже.

**⚠️ Зелёный `jest` не доказывает, что соберётся.** ts-jest транспилирует без проверки типов: ошибка типа проходит все тесты и всплывает только в `nest build` внутри `deploy.sh` — выкатка падает на PHASE 1 и откатывается. Так 18.12.2026 легла выкатка рекламы: в `ToolResult` не было варианта `kind: 'ad_draft'`, пять ошибок TS2322. Перед слиянием в main гонять `npx tsc -p tsconfig.build.json --noEmit` (фронт — `npx tsc --noEmit`).

**Если ты уже на ноде** (`hostname` — `ugliest-salmon`, рабочие клоны в `~/dev/`): с 24.09.2026 разработка идёт прямо там — сессии Claude в tmux на ноде, мак только окно VS Code. Тогда ssh-обёртки ниже не нужны: `npm ci` и `npx jest src/<каталог> --maxWorkers=2` — прямо в своём клоне `~/dev/spirits_back`. Деплой оттуда же — `bash ~/dev/spirits_back/scripts/deploy.sh`, ключи ко всем хостам на ноде есть. Запрет на живой чекаут действует с любой машины: `~/spirits_back` и `~/spirits_front` на ноде не трогать. `~/ci/` остаётся под прогоны, запускаемые с мака.

**Работать только в CI-клонах `~/ci/`, никогда в `~/spirits_back` и `~/spirits_front`.**
`~/spirits_back` на этой ноде — живой чекаут, из которого работает API `test.linkeon.io` на порту 3001. Переключение веток там уронит тестовый стенд. CI-клоны заведены отдельно и на живой стенд не влияют.

```bash
# 1. Локально: закоммитить и запушить ветку (код на ноду — через git, не rsync)
git push -u origin <ветка>

# 2. На ноде: обновить CI-клон и встать на КОНКРЕТНЫЙ sha
ssh dv@85.192.61.231 'cd ~/ci/spirits_back && git fetch -q origin && git checkout -q <sha>'

# 3. Прогоны там же
ssh dv@85.192.61.231 'cd ~/ci/spirits_back && source ~/.nvm/nvm.sh && npm ci && npx jest src/<каталог> --maxWorkers=2'
```

`--maxWorkers=2` — чтобы оставить ноде ресурс на живой тестовый стенд.

### Postgres на ноде для проверок против живой базы

Юнит-тесты подменяют `pg` целиком, поэтому SQL в них **не выполняется вообще**. Проверять запросы надо на настоящей базе — на ноде для этого есть Postgres на 5432 и роль `dv` (LOGIN CREATEDB, заведена 15.08.2026).

Схема: создать одноразовую базу, засеять минимальными копиями нужных таблиц, инстанцировать сервис с реальным `pg.Client` и напечатать результат. Так на этой фиче нашлись два дефекта, невидимых юнит-тестам: сломанное согласование числа («1 сообщений») и `UPDATE`, который на несуществующем `user_id` отрабатывает без ошибки и трогает ноль строк.

Подключаться через unix-сокет: `new Client({ database: '...', host: '/var/run/postgresql' })` — по TCP роль `dv` попросит пароль.

Suites `*.pg.spec.ts` без `PROVISIONING_PG_URL` **пропускаются**, поэтому для agents/chat полный прогон выглядит так (одноразовая база удаляется всегда):

```bash
cd ~/ci/spirits_back && source ~/.nvm/nvm.sh
DB=agent_versions_ci_$(date +%s)_$$
createdb -h /var/run/postgresql "$DB"
trap 'dropdb -h /var/run/postgresql --if-exists "$DB"' EXIT
PROVISIONING_PG_URL="postgres:///$DB?host=/var/run/postgresql" npx jest src/agents src/chat --maxWorkers=2
```

Проверить в итоге, что `agent-versions.pg.spec.ts` и `agents.upsert.pg.spec.ts` — PASS, а не skipped.

### Ловушки, на которые уже наступали

- **`source ~/.nvm/nvm.sh` обязателен** в каждой ssh-команде: вне nvm на ноде node не найдётся.
- **pnpm на ноде 11.1.3, на маке 11.5.2.** Флаг `--allow-build` там ещё не существует; блокировку postinstall-скриптов `esbuild` снимает `pnpm config set dangerouslyAllowAllBuilds true` (уже в `~/.npmrc` пользователя `dv`, репозиторий не трогает).
- **Бэк — `npm ci` по `package-lock.json`, не pnpm.** Так ставит `deploy.sh`; pnpm здесь только у фронта и лендинга. До `688f72e` `pnpm install` в бэке молча собирал неполный граф по брошенному lock-файлу, и `nest build` падал на `@livekit/protocol`.
- **Не склеивать `cd` в одну команду на два репозитория** — рабочий каталог переносится между звеньями `&&`, и вторая половина молча отработает в первом репо. Так уже терялся push фронта. Использовать `git -C <путь>`.
- **CI-клон ставить на sha, а не на имя ветки.** В общий чекаут на маке параллельная сессия коммитит в ту ветку, что там выставлена: 15.08.2026 чужая работа по почте поддержки уехала в `feat/balance-awareness` и вместе с ней в origin.
- **Временные скрипты класть в корень репо и удалять сразу** — `ts-node` не резолвит модули проекта из `/tmp`.

## Деплой (двухфазный: test → prod)

**Только через `scripts/deploy.sh`. Без исключений.** См. [DEPLOY POLICY](#-deploy-policy--читать-первым) в шапке файла — там же запрещённые действия и причина запрета.

Деплой идёт **из git** — никаких rsync с локалки. Пайплайн:

1. **PHASE 1 — test.linkeon.io** (`dv@85.192.61.231`). `git pull` → build → `pm2 restart` → smoke (`BASE_URL=https://test.linkeon.io`, `BASIC_AUTH=<линкеон>:<пароль>` из gitignored `scripts/test-server.env.local`).
2. **PHASE 2 — my.linkeon.io** (`dvolkov@212.113.106.202`). То же на проде. **Запускается ТОЛЬКО если PHASE 1 smoke зелёный.** Если test красный — deploy.sh выходит с кодом 1 ДО касания прода.

```bash
bash ~/Downloads/spirits_back/scripts/deploy.sh
```

Раскладка путей одинакова в обеих средах (с заменой `dvolkov` ↔ `dv`):
- `~/spirits_back/` — git-клон `dvvolkovv/spirits_back`, ветка `main` (главная/деплойная — deploy.sh катит `main`)
- `~/spirits_front_src/` — git-клон `dvvolkovv/spirits` (build делается тут)
- `~/spirits_front/` — nginx-served `dist/`

Полезные флаги: `TEST_ONLY=1`, `PROD_ONLY=1` (hotfix), `FRONT_ONLY=1`, `BACK_ONLY=1`, `SKIP_SMOKE=1`, `SKIP_TEST_SMOKE=1`, `SKIP_PROD_SMOKE=1`, `SMOKE_ONLY=1`. Полный список — в шапке `scripts/deploy.sh`.

### Релей `r.linkeon.io`

`deploy.sh` **не выкатывает** `relay-agent/`: он работает на `dv@5.101.115.184:/home/dv/file-agent` под PM2 `file-agent`. Если diff затрагивает этот каталог, после проверок и до живого backend E2E обязателен отдельный официальный выкат:

```bash
bash scripts/deploy-relay.sh <BASE_SHA> <TARGET_SHA>
```

**⚠️ BASE_SHA берётся с живого релея, а не из main, и живое дерево сверяется по содержимому.** Релей катится отдельно от `deploy.sh`, поэтому в нём месяцами живёт работа с веток, которой в main нет: на 18.12.2026 живой релей стоял на `ff961383` (ветка `relay/wikimedia-on-live`), а в main лежала БОЛЕЕ СТАРАЯ реплика о пределе шагов — выкат relay из main откатил бы пользователю текст с ветки `fix/visual-revisions`. Порядок: сверить md5 файлов `~/file-agent` с содержимым предполагаемой базы (скрипт проверяет только файлы из diff BASE→TARGET, остальные расхождения он не увидит), и вести ветку выката ОТ живой базы, перенося туда свою правку, а не наоборот. Там же сюрприз: `relay-agent/bin/stop-my-jobs` на релее отсутствует всегда — скрипт принимает только плоские пути `relay-agent/<файл>`.

Скрипт следует существующему relay-раннбуку: staging из точных SHA, syntax-check и все relay-тесты, запрет перезаписи несогласованных живых правок, рестарт без `--update-env`, затем `/health`. `flock` на `/tmp/linkeon-relay-deploy.lock` берётся до первого remote rm/mkdir/archive и держится весь streamed critical rollout; второй процесс останавливается до изменений. Отсутствие `health.inflight` означает legacy, не ноль: до marker скрипт включает `return 503` в `location /chat` `/etc/nginx/conf.d/parking.conf`, делает graceful Nginx reload и проверяет 503 при доступном health. PID старых Nginx workers записываются до reload и drain ждёт их выхода вместе с PM2 children, включая legacy uploads. В новом релее `/tmp/linkeon-relay-drain` отклоняет `/chat`, а health отдаёт `inflight`. После upgraded/rollback health сначала удаляется application marker, затем снимается Nginx gate и проверяются `/chat` + `/health`. При сбое прежнее дерево восстанавливается и проходит rollback health до снятия gates. Если rollback не удался, admission остаётся закрытым. Подробности — `relay-agent/README.md`. Нельзя считать выкат завершённым по одному backend smoke: старый релей останется незамеченным без отдельной фазы.

### Тестовый сервер

`test.linkeon.io` (`dv@85.192.61.231`, Ubuntu 24.04). Полный зеркальный стек: PostgreSQL/Redis/Neo4j/MinIO. SMS Aero и YooKassa отключены через пустые env. `DEBUG_SMS_CODES=true` + свой `DEBUG_SECRET` (не равен продовому). Доступ закрыт Basic Auth на уровне Nginx.

**Bootstrap (один раз):** `bash scripts/provision-test.sh`. Скрипт идемпотентный, можно перезапускать. Креды генерятся и складываются в `scripts/test-server.env.local` (gitignored).

<a id="почему-git-а-не-rsync"></a>**Почему git, а не rsync**: `rsync --delete` много раз сносил `.env`, `public/agent-avatars/` и `worker/.env` потому что они gitignored / отсутствовали локально. Каждое такое падение приводило к выпадению SMSAERO / OPENAI / ANTHROPIC / MCP_SECRET / NEO4J_* / KLING / PEXELS. Git-pull трогает **только tracked-файлы** — `.env` и `public/` на проде живут постоянно, никем не задеваются.

**Prerequisites на проде** (one-time setup):
- Pubkey `~/.ssh/id_rsa.pub` добавлен как Deploy Key в обоих GitHub-репах (read-only access)
- Обе репы клонированы (`/home/dvolkov/spirits_back`, `/home/dvolkov/spirits_front_src`)
- `pnpm` установлен в `~/.npm-global/` (PATH прописан в `~/.bashrc`)
- В `.env` на проде лежат секреты (см. бэкап `/home/dvolkov/backups/linkeon/`)

<a id="break-glass-recovery-только-если-deploysh-сам-сломан"></a>
### Break-glass recovery (ТОЛЬКО если `deploy.sh` сам сломан)

⚠️ **Это аварийная процедура для восстановления, а не способ выкатить фичу/фикс.**
Используется только если `scripts/deploy.sh` не запускается / падает на инфраструктурном шаге, а прод нужно срочно поднять. Если изменения не требуют пожарной выкатки — **сначала чините скрипт**.

Условия применения:
1. `deploy.sh` уронился до фазы прода (или прод уже сломан и `pm2` не отвечает на новый деплой).
2. Test-сервер недоступен / GitHub недоступен — и есть таймер.
3. Владелец/дежурный явно согласовал ручную выкатку.

Если все три условия не выполнены — **этими командами пользоваться нельзя**, идите чинить `deploy.sh`.

**Бэк** (через ssh):
```bash
ssh dvolkov@212.113.106.202 "cd /home/dvolkov/spirits_back && git fetch origin && git reset --hard origin/main && npm ci && npm run build && pm2 restart linkeon-api"
```

**Фронт**:
```bash
ssh dvolkov@212.113.106.202 "
  export PATH=\$HOME/.npm-global/bin:\$PATH
  cd /home/dvolkov/spirits_front_src && git fetch origin && git reset --hard origin/main
  echo 'VITE_BACKEND_URL=https://my.linkeon.io' > .env
  pnpm install --frozen-lockfile && pnpm build
  rsync -az --delete dist/ /home/dvolkov/spirits_front/
"
```

После break-glass:
1. **ОБЯЗАТЕЛЬНО** прогнать smoke: `bash ~/Downloads/spirits_back/tests/smoke/run.sh`.
2. Завести пост-мортем: почему `deploy.sh` не сработал и что нужно поправить, чтобы следующий деплой снова пошёл через скрипт.

## 💾 Бэкапы

Скрипт: `/home/dvolkov/backups/linkeon/backup.sh` на проде. Cron daily 03:00 UTC. Ретеншн 30 дней. Каждый снапшот → `/home/dvolkov/backups/linkeon/YYYYMMDD-HHMMSS/`:

| Файл | Что |
|------|-----|
| `spirits_back.env` | основной `.env` бэкенда (часто пропадал — главная причина существования этого backup'а) |
| `spirits_back-worker.env` | `.env` SMM-воркера |
| `linkeon.sql.gz` | `pg_dump` базы `linkeon` (chat history, profiles, payments, tokens, agents) |
| `neo4j.schema.txt` | human-readable schema snapshot (labels, relationship types, property keys, constraints, indexes, dbms info) через `cypher-shell`. Удобно дифать между снапшотами, чтобы ловить случайные изменения схемы без восстановления дампа. Делается ДО шага neo4j.dump, fail-soft при упавшем Neo4j. |
| `neo4j.dump.gz` | offline `neo4j-admin database dump` (Profile + Value/Belief/Desire/Intent/Interest/Skill nodes + relationships, ВКЛЮЧАЯ constraints/indexes). Делается через краткую остановку контейнера (~20с). |
| `agent-avatars.tar.gz` | PNG/JPG из `public/agent-avatars/` |

**Лог**: `/home/dvolkov/backups/linkeon/backup.log` (append).

**Ручной запуск**:
```bash
ssh dvolkov@212.113.106.202 "/home/dvolkov/backups/linkeon/backup.sh"
```

**Локальная копия на Mac** (отдельная машина — на случай если прод-сервер потеряется):
```bash
LATEST=$(ssh dvolkov@212.113.106.202 'ls -t /home/dvolkov/backups/linkeon/2*/ -d | head -1')
rsync -az "dvolkov@212.113.106.202:$LATEST" ~/Downloads/spirits_backups/$(date -u +%Y%m%d-%H%M%S)/
```

### Восстановление

**`.env`** — `scp` файла обратно на сервер, `pm2 restart linkeon-api`.

**PostgreSQL `linkeon`**:
```bash
scp linkeon.sql.gz dvolkov@212.113.106.202:/tmp/
ssh dvolkov@212.113.106.202 'gunzip -c /tmp/linkeon.sql.gz | psql "$(sed -n "s/^DATABASE_URL=//p" ~/spirits_back/.env | tail -n 1)"'
```
Строка подключения (`localhost:5433`, пользователь и БД `linkeon`) берётся из `DATABASE_URL` в `.env` на сервере — поэтому `.env` восстанавливается первым. Пароля базы в репозитории нет намеренно: репозиторий публичный.
Дамп с `--clean --if-exists` — DROP'ит существующие таблицы перед INSERT'ом, так что чистая накатка поверх работает.

**Neo4j**:
```bash
scp neo4j.dump.gz dvolkov@212.113.106.202:/tmp/
ssh dvolkov@212.113.106.202 "
  gunzip /tmp/neo4j.dump.gz
  docker cp /tmp/neo4j.dump neo4j:/tmp/neo4j.dump
  docker stop neo4j
  docker run --rm --volumes-from neo4j neo4j:5 neo4j-admin database load neo4j --from-path=/tmp --overwrite-destination=true
  docker start neo4j
"
```

**Avatars**:
```bash
scp agent-avatars.tar.gz dvolkov@212.113.106.202:/tmp/
ssh dvolkov@212.113.106.202 "tar xzf /tmp/agent-avatars.tar.gz -C /home/dvolkov/spirits_back/public/"
```

## Тестовые аккаунты
| | Телефон | Роль |
|--|---------|------|
| **Claude dev/test** | `79656445804` | **isadmin=true — этим номером Claude авторизует свои тестовые API-вызовы** |
| Admin (legacy) | `79030169187` | isadmin=true, реферальный лидер (test-leader); используется существующими тестами (julia-creator smoke и др.) |
| Test | `70000000000` | тестовый пользователь (smoke-пайплайн) |

DEBUG_SMS_CODES=true — код можно получить через `GET /webhook/debug/sms-code/:phone`
(все три номера в whitelist `isTestPhone` в `auth.controller.ts`).

> 🔒 **С 01.10.2026 debug-ручки (`/webhook/debug/sms-code`, `/debug/email-token`, `/debug/add-tokens`) требуют заголовок `X-Debug-Secret`.**
> Работают только при `DEBUG_SMS_CODES=true` + `DEBUG_SECRET` (≥32 знаков) в `.env` бэкенда + совпавшем заголовке; иначе — 404, как будто ручки нет. Без `DEBUG_SECRET` ручки выключены. Код — `src/auth/debug-access.ts`.
> Секрет лежит **только в `.env` сервера** — в репозиторий (он публичный), в доки и в коммиты его не класть. У прода и теста секреты **разные**. `deploy.sh` сам дописывает строку, если её нет (`ensure_debug_secret`), и передаёт секрет смоуку.
> **Секрет не печатать (`echo`, `cat .env`, лог, отчёт) и не экспортировать** — только в переменную оболочки и явно в команду, которой он нужен. **Для экспериментов брать секрет test, не prod**; прод — только когда проверяется сам прод.
> ```bash
> # test.linkeon.io — для экспериментов
> DEBUG_SECRET=$(ssh dv@85.192.61.231 "sed -n 's/^DEBUG_SECRET=//p' /home/dv/spirits_back/.env")
> curl -s -H @<(printf 'X-Debug-Secret: %s\n' "$DEBUG_SECRET") https://test.linkeon.io/webhook/debug/sms-code/70000000000
> # тесту — явно в его команду, без export
> DEBUG_SECRET="$DEBUG_SECRET" BASE_URL=https://test.linkeon.io node tests/smoke/smoke.js
> # прод — тем же способом, путь /home/dvolkov/spirits_back/.env на dvolkov@212.113.106.202
> ```
> Тесты (`tests/smoke`, `tests/playwright`, `tests/*.e2e.*`) берут секрет из `DEBUG_SECRET` через `tests/debug-secret.js` и без него падают с подсказкой. `debug/email-token` отвечает только для тестовых почт (`*@example.com`, `claude.*@linkeon.io`). Смоук отдельно проверяет, что без заголовка и с неверным ручки отвечают 404 (`tests/smoke/debug-lock.js`).
>
> 🔢 **Код из SMS — не больше 5 попыток** (`src/auth/sms-code.ts`): счётчик `sc-att-<phone>` живёт столько же, сколько код (300 с); пятая неверная попытка гасит код (`check-code` отвечает 401 «Too many attempts. Code not found, request a new code»), нужен новый запрос SMS. Тот же лимит — у привязки телефона. Тесты входят верным кодом с первой попытки и лимита не касаются.

> ⚠️ **`79656445804` — «двойной» номер: это ЛИЧНЫЙ телефон владельца И dev/test-номер Claude.**
> С 2026-07-10 обычный вход с телефона на него шлёт **реальную SMS** (иначе владелец не мог войти). Поэтому Claude в своей SMS-церемонии ОБЯЗАН глушить реальную SMS флагом **`?nosms=1`**:
> `GET /webhook/898c938d-.../sms/79656445804?nosms=1` → код по-прежнему в Redis (`/webhook/debug/sms-code/79656445804`).
> Без `?nosms=1` каждый тестовый вход Claude пришлёт владельцу SMS (спам + расход). Чисто служебные номера (`70000000000/79030169187/79169403771/790300xxxxx`) глушатся всегда, флаг не нужен.

## 🧪 ОБЯЗАТЕЛЬНЫЕ ТЕСТЫ

### Smoke-пайплайн (после **каждого** деплоя)

Три слоя × ~1.5 мин, 24 проверки. Запускается автоматически через `scripts/deploy.sh` (шаг 6), либо отдельно:

> ⚠️⚠️ **Выкатку и браузерный слой запускать С НОДЫ (`~/dev/spirits_back`), не с мака.**
> Playwright ходит на стенд по сети той машины, где запущен скрипт. С мака канал до
> `test.linkeon.io` и `my.linkeon.io` рвёт TLS: 21.12.2026 слой лёг 21 тестом с
> «Client network socket disconnected before secure TLS connection was established»
> и тянулся 23 минуты. Те же тесты с ноды — 21 зелёный за 37 секунд. Падение
> выглядит как регрессия интерфейса и уводит разбор в код, которого никто не трогал.
>
> ⚠️ **Бинарь playwright у ноды и у мака в разных местах.** На ноде рядом со спеками
> лежит свой `tests/node_modules`, на маке и на стендах его нет. Брать надо тот, из
> которого спеки резолвят `@playwright/test`, иначе весь слой падает на «two different
> versions of @playwright/test» ещё до первого сценария (`run.sh` это уже умеет).

```bash
bash ~/Downloads/spirits_back/tests/smoke/run.sh         # все три слоя
bash ~/Downloads/spirits_back/tests/smoke/run.sh unit    # 12 unit-тестов (Jest)
bash ~/Downloads/spirits_back/tests/smoke/run.sh api     # 9 API+DB (Node)
bash ~/Downloads/spirits_back/tests/smoke/run.sh browser # 3 Playwright
```

#### Анти-флейк (доверяй результату, не перепроверяй вручную)

Smoke бьёт по холодным путям сразу после рестарта (LLM / r.linkeon.io / Neo4j
reconnect), поэтому одиночный прогон иногда даёт ложный «Failed to fetch». Чтобы
флейк **не валил хороший деплой ложным откатом**, в `deploy.sh` встроены пять уровней:

1. **Smoke-ретрай** (`SMOKE_ATTEMPTS`, default 2): фаза считается красной, только
   если **все** попытки красные. Первый прогон ещё и прогревает приложение, так
   что транзиентный флейк проходит со второй попытки. Откат на проде — лишь при
   стабильно красном (реальная регрессия).
2. **Playwright `retries: 2`**: браузерные one-off ошибки авто-ретраятся внутри прогона.
3. **`ssh_remote` ретрай транзиентного SSH (код 255)**: `Connection reset` /
   `kex_exchange_identification` больше не обрывают деплой и откат на середине.
4. **Внешние зависимости не валят деплой**: проверка генерации картинок завязана
   на платный сторонний Google Imagen (тот же `GOOGLE_AI_API_KEY`, что у Veo). Её
   апстрим-падение (5xx/timeout/квота) → `⊘ SKIP` с предупреждением, НЕ fail —
   иначе блип Google откатывал бы несвязанные деплои. Наша инфра (MinIO/Nginx)
   всё равно проверяется public-fetch'ем при успешной генерации, а 4xx (наш
   конфиг/auth) остаётся фатальным.
5. **Остывание стенда между слоями** (`tests/smoke/stand-quiet.js`): слой API
   пингует все 18 ассистентов, и каждый ход в `setImmediate` тянет консолидацию
   в Neo4j и извлечение задач. Браузерный слой первым делом просит
   `/webhook/profile` — он читает тот же Neo4j — и на занятом стенде не
   укладывается в свои 20 с: 08.12.2026 так разом покраснели семь тестов
   (админка, онбординг, чат, приватность), 53 минуты против 15 на остывшем.
   Перед слоем 3 ждём условие — три замера профиля подряд быстрее 3 с, потолок
   3 минуты, — а не фиксированную паузу. Выкат не валит никогда: не успокоился
   — говорит вслух и идёт дальше. ⚠️ Ретрай `SMOKE_ATTEMPTS` этот случай НЕ
   ловит: порядок слоёв одинаков на каждой попытке, красно на обеих, и флейк
   выглядит настоящей регрессией.

Вывод: **зелёный `ALL PHASES GREEN` достоверен — ручная перепроверка не нужна.**
Откат срабатывает только на НАШИХ регрессиях (auth/chat/agents/DB/инфра),
красных на всех попытках; транзиент и внешние сервисы его не триггерят.

**Слой 1 — Jest unit** ([tests/unit/extractJsonObject.test.js](tests/unit/extractJsonObject.test.js))
Пинит толерантный JSON-парсер для `Neo4jService.consolidateFromChat` — 12 кейсов: markdown-fences, прозa до/после, вложенные `{}`, эскейпы, регрессия на «position 105».

**Слой 2 — API + DB smoke** ([tests/smoke/smoke.js](tests/smoke/smoke.js))
9 критических путей против `https://my.linkeon.io`:
1. `/webhook/agents` отдаёт 14 ассистентов, Райя на месте
2. SMS-send + debug-OTP + check-code → JWT (доказывает что `DEBUG_SMS_CODES=true` и `DEBUG_SECRET` на месте; смоуку нужен env `DEBUG_SECRET`); debug-ручки без заголовка и с неверным — 404 JSON (`debug-lock.js`)
3. `/webhook/profile` и `/webhook/user/tokens/` с JWT
4. `/webhook/soulmate/chat` стримит ответ (покрывает `streamUniversalAgent` → r.linkeon.io)
5. `custom_chat_history` получил свежие строки (покрывает `saveChatHistory` в `setImmediate`) — DB-чек через SSH+psql; строку подключения он берёт на сервере, из `DATABASE_URL` в `.env` бэкенда ([tests/smoke/db-psql.js](tests/smoke/db-psql.js)), так что смена пароля базы смоук не ломает
6. Аватар Райи отдаётся (image/jpeg)

**Слой 3 — Playwright** ([tests/playwright/smoke.spec.js](tests/playwright/smoke.spec.js))
3 сценария в headless Chromium:
1. Логин через debug-OTP → `/chat` → сайдбар с ассистентами рендерится
2. Chat-interface работает с pre-selected ассистентом
3. **Per-tab independence** (регрессия на cross-tab leak): два browser-context'а держат разные `sessionStorage.selected_assistant` без перетеканий

### Глубокое покрытие (запускается выборочно при больших изменениях)

#### API-suite (32 теста)
Все эндпоинты: auth, profile, agents, chat, tokens, payments, referral, admin, search, compatibility, imagegen.
```bash
cd ~/Downloads/spirits_back/tests && node runner.js --suite api
```

#### E2E с авторизацией (18 тестов)
SMS OTP → JWT → профиль → агенты → стриминг → история → смена агента → email → аватар → реферал.
```bash
cd ~/Downloads/spirits_back/tests && node runner.js --suite e2e
```

#### Реферальная система E2E (20 сценариев, на сервере)
```bash
scp ~/Downloads/spirits_back/tests/referral.e2e.sh dvolkov@212.113.106.202:/tmp/
ssh dvolkov@212.113.106.202 "bash /tmp/referral.e2e.sh"
```
Покрывает: создание L1/L2 лидеров, slug-регистрацию, повторную регистрацию, деактивацию, комиссии (direct+upstream), множественные оплаты, статистику, admin mark_paid / mark_all_paid / toggle, summary, cleanup.

#### Video / chat-tools E2E
```bash
bash ~/Downloads/spirits_back/tests/video.e2e.sh
bash ~/Downloads/spirits_back/tests/chat-tools.e2e.sh
```

#### Все «глубокие» разом
```bash
cd ~/Downloads/spirits_back/tests && node runner.js  # api (32) + e2e (18) = 50
```

## Справка о Linkeon для ассистентов (platform-kb)

Ассистенты отвечают на вопросы о платформе по справке — инструменту `linkeon_help` на точке `/webhook/mcp/products` (спека `docs/superpowers/specs/2026-10-24-platform-help-design.md`). Статьи — `src/platform-kb/articles/<тема>.ts`, текст на русском; подписи кнопок — из локалей фронта (`src/platform-kb/labels.generated.ts`), числа — из констант списания (`src/platform-kb/values.ts`).

**Правило сопровождения.** Новая функция или раздел кабинета, изменённая цена или лимит, переименованный пункт меню — в том же изменении:
1. статья в `src/platform-kb/articles/` (новая тема — ещё и в `articles/index.ts` и в `SPEC_TOPICS` в `kb.spec.ts`);
2. подписи — `node scripts/sync-kb-labels.mjs <путь к spirits_front>` и дифф `labels.generated.ts`;
3. новое число — константой, которую берут и списание, и `values.ts`; цифру в тексте статьи сторож не пропустит;
4. «Помощь» фронта (`help.guides`, `help.faq` в локалях) — если её это касается.
5. новый раздел или карточка кабинета, на которую ассистент может дать ссылку, — адрес в `src/platform-kb/section-links.ts` И в `spirits_front/src/utils/cabinetSections.ts`, плюс общая таблица «АДРЕСА РАЗДЕЛОВ» в `section-links.spec.ts` и `cabinetSections.test.ts` — дословно одна и та же (сверка: `diff` блоков между метками, план `2026-10-27-assistant-links-sources-roles`, задача С1). Фронт катится не позже бэка. В сборке из стора адресов кабинета нет (Apple 3.1.1, APK).

Все статьи одним файлом для глаз: `npx ts-node scripts/render-kb.ts ru web` (на ноде). Живая проверка после выката — `tests/platform-help.e2e.mjs` (на проде, тестовым аккаунтом).

## API Endpoints

### Auth (публичные)
- `GET /webhook/{uuid}/sms/:phone` — запрос SMS кода (им же — код для привязки телефона). `:phone` — только цифры с кодом страны, иначе 400 `invalid_phone`. Лимиты настоящих отправок: на номер 60 с / 3 в час / 5 в сутки → 429 `too_many_requests` + `retryAfterSec`; известные номера (аккаунт или телефонный способ входа) — общий `known` 60/200 → тоже 429; новые — `global` 30/100, не на 7 ещё `intl` 5/15 → ответ как при успехе, но без SMS (иначе 429/200 выдаёт, зарегистрирован ли номер). Закрытие общего счётчика — Telegram владельцу раз за окно. Тестовые номера не считаются. Пороги и `SMS_LIMIT_*` — `src/auth/sms-limits.ts`
- **Снять лимит руками.** Redis прода — docker `redis:7` на `localhost:6380` (его и указывает `REDIS_URL` в `~/spirits_back/.env`; голый `redis-cli` без `-p` уходит в пустой системный на 6379). Если в `REDIS_URL` есть пароль — передать его `redis-cli -a`, сюда не переносить. Номер: `redis-cli -p 6380 DEL sms-lim:phone:<номер>:interval sms-lim:phone:<номер>:h sms-lim:phone:<номер>:d`. Общие: `sms-lim:global:h|d`, `sms-lim:intl:h|d`, `sms-lim:known:h|d` (отметки алерта — `sms-lim:alerted:*`). Письма со ссылкой входа: `ml-rate-addr:<ящик>:gap|10m`, `ml-rate-global:10m`. Счётчик — число SMS/писем в окне, срок ключа — остаток окна (`redis-cli -p 6380 GET`/`TTL`)
- `GET /webhook/{uuid}/check-code/:phone/:code` — проверка кода, возврат JWT
- `POST /webhook/auth/refresh` — обновление JWT
- `GET /webhook/debug/sms-code/:phone` — debug: получить код из Redis (только с заголовком `X-Debug-Secret`, см. «Тестовые аккаунты»)

### Profile
- `GET /webhook/profile` — профиль с данными из Neo4j (values, beliefs, desires, intents, interests, skills)
- `POST /webhook/profile-update` — обновление profile_data
- `DELETE /webhook/profile` — удаление аккаунта
- `GET /webhook/user-profile?userId=` — профиль другого пользователя
- `POST /webhook/set-email` — установка email

### Удаление аккаунта: очистка (`src/account-deletion`)
- С выката Gate D (18.11.2026) воркер очистки удалённых аккаунтов **включён по умолчанию**: cron `0 23 * * * *` — раз в час в HH:23, под advisory lock `1947433922` (lock занят — тик пропускается). Тик берёт только аккаунты, удалённые ≥ 30 дней назад: доводит их purge-задачи и повторяет их упавшие задачи по backoff (до 6 ч). Упавший стоп свежего удаления воркер до срока не повторяет — его повторяет повторный `DELETE` (клиент получил 503).
- Тот же тик выполняет `account.core.purge` аккаунтов, проигравших слияние (merge-loser): при слиянии синхронно идут только стопы (`stopOnly`), а данные проигравшего аккаунта стираются тиком через 30 дней.
- Выключить: `ACCOUNT_DELETION_WORKER_ENABLED=false` в `.env` + рестарт процесса — только через `deploy.sh`, без ручного `pm2`. Значение сравнивается после trim и без учёта регистра:

  | Значение | Воркер |
  |---|---|
  | `false`, `0`, `off`, `no` | выкл |
  | `true`, `1`, `on`, `yes` | вкл |
  | нет переменной, пусто, одни пробелы | по умолчанию — вкл |
  | любое другое непустое (`disabled`, `fasle`, `выкл`, `2`) | выкл + warn при старте и на каждом пропущенном тике |
- Выключатель гасит только часовой тик (purge через 30 дней и повторы). Явный `DELETE /webhook/profile` (стопы и core) и `stopOnly` при слиянии аккаунтов работают всегда.
- Журнал (значение env — не длиннее 32 символов): при старте — `очистка удалённых аккаунтов: включена|выключена (env=…)`; после каждого тика с lock — `… тик accounts= errors= done= failed= cancelled= stale= ms=` (только числа; `failed` уйдёт на повтор); при нераспознанном значении — warn `… тик пропущен (env=… не распознан …)` раз в час.

### Avatar
- `GET /webhook/avatar` — аватар пользователя (binary file)
- `POST /webhook/avatar` — загрузка аватара
- `PUT /webhook/avatar` — загрузка аватара (альтернативный метод)
- `GET /webhook/{uuid}/agent/avatar/:agentId` — аватар агента (redirect)

### Agents
- `GET /webhook/agents` — список агентов (публичный)
- `GET /webhook/agent-details` — агенты с system_prompt (auth)
- `POST /webhook/change-agent` — смена предпочтительного агента
- `POST /webhook/agent` — создание/обновление агента (urlencoded: agent-id, name, system_prompt, description)

### Chat
- `POST /webhook/soulmate/chat` — стриминг чат (NDJSON: begin/item/end). Body: `{chatInput, assistant}` или `{message, assistantId}`
- `GET /webhook/chat/history?assistantId=` — история чата
- `DELETE /webhook/chat/history?assistantId=` — очистка истории
- `POST /webhook/mcp/linkeon` — инструменты ассистентов релея (`mcp__linkeon__*`); Bearer — токен хода (`src/mcp/linkeon-tool.token.ts`), пользователь из подписи, аргумента `userId` нет. Прежние `/mcp` и вход по общему секрету `MCP_SECRET` сняты (2026-11, спека `docs/superpowers/specs/2026-10-26-mcp-turn-token-design.md`). Ручная проверка — токен выпускается на самом сервере и не печатается:
  ```bash
  ssh dvolkov@212.113.106.202 'cd ~/spirits_back && umask 077 && node -e "require(\"dotenv\").config(); const t = require(\"./dist/mcp/linkeon-tool.token\").signLinkeonToolToken(\"70000000000\"); process.stdout.write(\"Authorization: Bearer \" + t + \"\\n\")" > /tmp/lt.hdr && curl -s -m 20 -X POST http://127.0.0.1:3001/webhook/mcp/linkeon -H @/tmp/lt.hdr -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}" | grep -o "\"name\":\"[a-z_]*\"" | head -3; rm -f /tmp/lt.hdr'
  ```

### Память загрузок (`src/chat/chat-uploads`; спеки `docs/superpowers/specs/2026-11-13-chat-upload-memory-design.md` и `2026-11-16-chat-uploads-media-notes-design.md`; на проде и test с 17.11.2026)
Ассистент помнит исходные файлы пользователя, человек видит их в панели «Медиа/Файлы» и удаляет оттуда. Реестр — таблица Postgres `chat_uploads`: миграции 001–002 применяет сам `ChatUploadsModule` при старте, 002 добавила `source` (`web`/`scan`/`telegram`), `thumb_key`, `note`, `note_updated_at`, `note_assistant_id`. Байты — **приватный** bucket MinIO `linkeon-chat-uploads`: никаких анонимных политик, даже точечного `s3:GetObject`, — чтение только через бэкенд. Миниатюры картинок — webp до 480 px в том же бакете, `thumbs/<storage_key>.webp`.
- **Флаг `CHAT_UPLOADS_ENABLED`** (env, включён на проде и test 17.11.2026). Без него реестр не опрашивается, блок загрузок не подставляется, `note_file` нет в инструментах, панель отдаёт только файлы ассистента
- Что сохраняется: файлы `upload-and-chat` (веб и приложения, `source='web'`) и PDF Маши из `scan-document` (`source='scan'`, всегда `<userId>_3`, без отдельной fresh-сессии)
- Маршруты владельца (JWT): `GET /webhook/chat-uploads/:id` — оригинал, `GET :id/thumb` — миниатюра, `DELETE :id` — удаление (204; повтор и чужой id — 404). Без валидного токена и без подписи — 401. Чужой, удалённый и кривой id неотличимы (404). Доступ ассистента: `GET :id?exp=<unix>&sig=<hmac>` — HMAC-SHA256 от `chat-upload:v1:<id>:<exp>` на `JWT_SECRET`, TTL 1 час, подпись чеканится каждый ход; пользователю такая ссылка не показывается
- Блок `Earlier user uploads` (до 10 последних загрузок сессии) — строка `id | имя | вид | дата UTC | комментарий` и подписанная ссылка; только в пер-ходовой части промпта (у Маши — после волатильной части `opts.system`)
- **Комментарии** — инструмент `note_file` (веб MCP products, локальный CLI Маши, белый список релея `PRODUCTS_TOOLS`): ассистент после работы с файлом пишет 1–3 предложения (до 500 знаков; управляющие символы и `\p{Cf}`, кроме ZWJ/ZWNJ, вырезаются). `find_files` ищет загрузки по имени и комментарию и отдаёт `id` для `note_file`
- Загрузка как исходник: `edit_image`/`compose`/`upscale` (форматы png/jpeg/webp/heic/heif) и портрет видео (png/jpeg/webp) принимают адрес `https://<свой origin>/webhook/chat-uploads/<id>` — байты берутся из бакета с проверкой владельца. Отказы «не найдена / не картинка / больше N МБ» — ошибки пользователя в `problem-classify.ts`. В Telegram загрузка исходником запрещена при любом флаге (маркеры идут от имени владельца бота). Результаты правок, как все сгенерированные картинки, лежат в публичном `linkeon-assets` и при удалении загрузки не удаляются
- Удаление из панели: объект и миниатюра из MinIO, строка реестра, строка 📎 в истории переписывается в «… — файл удалён» (поиск по сырой строке, в замене — очищенное имя)
- Удаление аккаунта — шаг `chat-upload.purge` конвейера удаления (`chat-upload-account-deletion.adapter.ts`): оригиналы и миниатюры (по `thumb_key` и по вычисленному ключу), затем строки. `ChatUploadsService.deleteForUser` удалён
- Журналы загрузок — только вид ошибки (`err-kind.ts`) и обезличенный ключ объекта (`logId` uuid-префикса `storage_key`): ни имён файлов, ни комментариев, ни ключей сессий с телефоном. Греп при разборе: `saveOriginals: failed`, `thumbnail skipped`, `thumbnail upload failed`, `upload context failed`, `AccessDenied`
- Откат: `CHAT_UPLOADS_ENABLED=false` + redeploy — безопасно; байты и строки остаются (их уносит удаление файла или аккаунта). Откат кода на версию до 17.11 вернул бы старый адаптер удаления (миниатюры не стирались бы при удалении аккаунта)
- **Серверная часть — ручная, вне репо, сделана 17.11.2026 на проде:** бакет в политике MinIO `smm-rw` (Put/Get/Delete/ListBucket; прежняя политика — `~/smm-rw.before-chat-uploads.json`), `linkeon-chat-uploads` в `BUCKETS` серверного `minio-mirror.sh` (`/home/dvolkov/backups/linkeon/`, прежний — `minio-mirror.sh.before-chat-uploads`). На test ключ приложения — администратор MinIO, политика не нужна. `createBucketIfAbsent` сначала делает HeadBucket и создаёт бакет только при 404 — ключу приложения не нужен `s3:CreateBucket`

### «Чистый лист» — точка отсчёта памяти (`src/chat/context-reset`, спека `docs/superpowers/specs/2026-11-17-context-reset-design.md`)
Лента у пары «пользователь + ассистент» одна; «Чистый лист» — серверная точка, после которой ассистент помнит профиль и только новые сообщения (на любом устройстве, в рутине и в «Пути»). Таблица `chat_context_resets` (`user_id`, `assistant_id` — text, PK по паре; `reset_at timestamptz`, `CHECK isfinite`), миграцию применяет `ContextResetModule` при старте. Одна строка на пару, точка движется **только вперёд** (`GREATEST`): два нажатия в разных вкладках или запоздалая метка старого клиента не возвращают забытое.
- `POST /webhook/chat/reset-context` (JWT) `{assistantId}` → `{resetAt}` — точка «сейчас» по часам базы; кривой id — 400, сбой записи — 503. `GET /webhook/chat/history` отдаёт `contextResetAt` (ISO или `null`) — по нему кабинет рисует черту
- Читают через `ChatContextResetService.getOrNull` (сбой чтения → `null`, ход идёт с прежней памятью): `ChatService` — ключ сессии релея `…_r<мс>` (`relay-session.ts`: новая точка — новая сессия релея), хвост переписки, память загрузок (`uploadContextBlock`, параметр `since` обязателен), задачи (только созданные после точки), гостевая приписка (после точки не берётся), ключ дедупа; `agentReply` рутин и «Пути» (та же сессия релея; изолированные пробы с `sessionIdOverride` — без точки); план действий (`ActionPlansService.generate`); голос Романа — преамбула `VoiceCallService` и сборщик контекста `ContextService` («Из переписки», «Чем кончился прошлый разговор»)
- Изолированная `_fresh_<ts>`-сессия осталась **только у пингов мониторинга** (`probe: true` от `TEST_USERS`). Старые клиенты (вкладки до выката, Flutter, OTA Capacitor) с `fresh: true` + `freshTs` ставят точку на свою метку (`POST /webhook/soulmate/chat` и `/webhook/agent/upload-and-chat`), а ход идёт в основную ленту; метка вне окна [2024-01-01, now + 5 мин] отвергается — точки нет, в журнал идёт сдвиг метки. Адрес ассистента не в форме `reset-context` (число или `custom:<uuid>`; сюда же запасной `'Роман'` загрузки без `assistantId`) — точки нет, молча. `scan-document`, план действий, «Медиа и файлы» и история `fresh`/`freshTs` не читают
- Удаление аккаунта (core, `profile-account-deletion.adapter.ts`) стирает точки; `reset()` удалённому (`user_id.state = 'deleted'`) не пишет — код `ACCOUNT_DELETED` (живой access-токен до 2 ч иначе оставил бы строку-сироту)
- Журналы — только id ассистента и вид ошибки (`chat-uploads/err-kind.ts`): без userId (у телефонных аккаунтов это номер), ключа сессии и текста
- Разовый перенос старых листов в основные ленты — `scripts/oneoff/2026-11-17-merge-fresh-sessions.sql` (откат — `…-rollback.sql`; порядок и команды — в шапке скрипта и в плане, раздел «Выкат»). Карту отката и аудит точек он пишет в `oneoff_20261117_fresh_map` и `oneoff_20261117_resets_audit` — удалить через 7 дней после выката (в аудите `user_id`, удаление аккаунта его не чистит)
- **Откат выката** на версию без фичи вернёт ассистентам память до точки: старый код точку не читает и резюмирует прежние сессии релея без `_r<мс>` — разговор после точки ассистент «забудет», а сказанное до неё вспомнит. Таблица при этом остаётся, а старый код точки не чистит — аккаунты, удалённые в окне отката, оставят строки в `chat_context_resets`. Снимать разовым запросом осторожно: `state = 'deleted'` стоит и у проигравших слияния в 30-дневном окне

### Проба без входа (`src/guest-trial`, на проде с 31.10.2026)
Новое устройство на `/` или `/chat` веб-кабинета получает несколько ответов ассистента до входа; после входа разговор переезжает в аккаунт. Спека — `docs/superpowers/specs/2026-10-30-guest-trial-design.md`. Кому проба, решает кабинет (`spirits_front/src/components/guest/decideUnauthEntry.ts`): в Capacitor, на других адресах и на устройстве, где уже входили, — экран входа.
- `GET /webhook/guest/config` — `{mode, answersPerTrial, maxChars}`; `POST /webhook/guest/chat` — ход гостя (NDJSON, как чат; та же `CHAT_MODEL`, без инструментов и без запасного Qwen, `--no-session-persistence`, пустой cwd `/tmp/linkeon-claude-empty`); `POST /webhook/guest/session` `{token}` — разговор пробы после перезагрузки. Все три — без входа: чужой `Origin` (не my/test.linkeon.io и не localhost) → 403, тело больше 64 КБ → 413
- `POST /webhook/guest/claim` (JWT) `{token}` — перенос пробы в историю того же ассистента + приписка для первого хода после входа (Redis, сутки, `guest-carry.ts`). Профиль ценностей из пробы НЕ дополняется — решение 31.10: общий компьютер
- `POST /webhook/admin/guest-trial` (админ) — `{action: status|enable|preview|disable|set}`, для `set` — `{limits: {…}}`
- **Выключатель** — таблица `guest_trial_settings` (`key`, `value jsonb`), кэш 15 с: `mode` — `"off"` / `"preview"` (проба только во вкладке с `?trial=1`) / `"on"`; `limits` — только переопределения поверх `DEFAULT_GUEST_LIMITS` (`guest-trial.types.ts`). Откат без выката — `UPDATE guest_trial_settings SET value = '"off"', updated_at = now() WHERE key = 'mode'`
- Общие окна лимитов — Redis `guest-lim:*`; хранение — неперенесённая проба 7 дней после последнего сообщения, перенесённая строка 90 дней без текста (cron `guest-trial-purge`); воронка — события `guest_trial_*` в `events` и `guest_trial_sessions` (`answers`, `cost_usd`, `claimed_at`)

### Telegram-бот через релей

С 2026-12 ход Telegram-бота может идти через релей, как веб-чат: те же инструменты, файлы документами, личка с ботом — тот же разговор, что и веб-чат (спека `docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md`). Путь выбирает переключатель в базе, выката не нужно:

```sql
-- off — старый локальный путь; owner — через релей только ходы владельца в личке и в своей группе без посторонних; on — все
INSERT INTO tg_bot_settings (key, value) VALUES ('relay_mode', '"owner"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
```

Кэш режима — 30 секунд. Нет строки или незнакомое значение — `off`; сбой чтения — последний прочитанный режим, а если его не было — `off`. Перенос старой лички в ленту веба — разово, при первом ходе лички через релей; отметка — `tg_bot_settings.private_legacy:<configId>`.
- Видео хода находится по метке хода: `video_jobs.chat_turn_id` (миграция `src/video/migrations/005_video_jobs_chat_turn.sql`, применяется в `VideoService.onModuleInit`); метка едет в подписанном токене инструментов Linkeon (claim `turn`). Веб метки не ставит и ищет видео по времени
- Хвост хода — реплики людей после отметки `tg_bot_settings.relay_tail:<configId>` (`{ lastId }` — `tg_bot_messages.id`). Отметку двигает только успешный ход через релей. Ход старым путём в любом режиме, и в `off` тоже, после ответа сбрасывает её (`TgRelayTurnService.clearTailMark`: пишет `null`, только если отметка была) — иначе после `on` → `off` → `on` первый ход через релей подал бы как новые до 20 реплик, на которые уже ответил старый путь. Ручной сброс перед включением не нужен; аварийно (например, после отката кода на версию, где старый путь отметку не сбрасывал) — `DELETE FROM tg_bot_settings WHERE key LIKE 'relay_tail:%';`
- Поля Taler ID — в любом ходе с личными инструментами (личка и группа, где владелец один)
- У группы две сессии релея — с личным владельца и гостевая (`_g`), отметка хвоста одна. Что ответила другая сессия или старый путь, сессия получает блоком в теле хода (`TgRouterService.relayMissed`); до какой реплики она видела разговор — `tg_bot_settings.relay_seen:<ключ сессии>`
- Вложения сообщения уходят на релей всегда, файлы папки чата — один раз на сессию релея (релей хранит загрузки в папке хода, сессия их помнит): отметка `tg_bot_settings.relay_ws:<ключ сессии>` (`{ sent }` — `путь|размер|mtimeMs`, последние 500), пишет только успешный ход. Сбой чтения отметки — ход только с вложениями сообщения. Новая сессия с большой папкой получает старые файлы порциями по 10 за ход (лимит релея). Релей потерял сессию или папку загрузок (чистка, переезд) — аварийно `DELETE FROM tg_bot_settings WHERE key LIKE 'relay_ws:%';`, иначе файлы папки не уйдут, пока не сменится ключ сессии
- Пересланное сообщение в личке — ход без личного: при `owner` оно идёт старым путём и в общий разговор с вебом (ленту веба, сессию релея) не попадает; при `on` — через релей с правами `guest`, в общий разговор
- Упавший ход Telegram через релей не списывается вовсе (`runChannelTurn`: `tokens: 0` при любой причине сбоя) — частичного списания, как у веба (`partial-billing.ts`), нет
- **До выката ветки** миграцию `src/chat/migrations/001_custom_chat_history_channel.sql` прогнать вручную на стенде и проде: при старте API её `ALTER` на горячей таблице с `lock_timeout 5s` может не взять блокировку, и API не поднимется. Команды — в плане `docs/superpowers/plans/2026-12-25-tg-bot-via-relay.md`, «К задаче 21»

### Напоминания и карточки событий

С 2026-12 принятое предложение ассистента ставит напоминание (спека `docs/superpowers/specs/2026-12-28-tg-bot-calendar-reminders-design.md`). О деле — в его срок, о встрече, которую храним сами (`linkeon_events`, календарь не подключён), — за 30 минут; о событии в подключённом календаре напоминает он сам. Пуш уходит всегда, личка Telegram и карточки «Добавить / Отклонить» в боте — по переключателю, выката не нужно:

```sql
-- off (или нет строки) — в Telegram ни карточек, ни напоминаний, propose_calendar_event боту закрыт; on — всем
INSERT INTO tg_bot_settings (key, value) VALUES ('tg_calendar_mode', '"on"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
```

- Карточки в Telegram идут только ходами через релей (`relay_mode`); карточка из группы приходит владельцу в личку
- Записать предложение можно одним путём — `acceptProposal` (`src/calendar/proposal-accept.ts`): веб, лаунчер и Telegram. Второй `acceptProposal` того же предложения ничего не пишет
- Строки и сроки — `RemindersService` (`reminders`: `pending` → `sending` → `done`/`cancelled`), отправка — `ReminderDispatchService` раз в минуту. Исход неизвестен (таймаут, упал процесс) — второй раз не шлём; Telegram точно не принял — повтор через 1, 5 и 15 минут; опоздало больше чем на 12 часов — не шлём
- Дело перед отправкой сверяется (`ReminderTargetService`): сделано — молчим, перенесли — ждём нового срока, удалили — напоминание снимаем
- «Через час» и перенос одного дня рутины — отдельная строка `reminders` (`snoozed`): приходит один раз, серию не сдвигает; `recurrence` в ней остаётся, чтобы «Сделано» закрыло день, а не всю рутину
- Отменить: ассистенту — `manage_routine` с `action=cancel_reminder` (отдельный инструмент потребовал бы выката релея), в Telegram у повтора — кнопка «Больше не напоминать»

### Модель ответов: общий рубильник (`src/common/services/global-llm-provider.service.ts`, спека `docs/superpowers/specs/2026-10-31-global-llm-switch-design.md`)
- `GET/POST /webhook/admin/llm-provider` (админ) — `{provider: 'claude'|'qwen'|'kimi'}`; модель без ключа на сервере — 409 `no_key`. Каждое переключение — лог и сообщение в группу алертов; пока не Claude — напоминание раз в сутки в 10:01 МСК (cron `'0 1 10 * * *'`, `GlobalLlmReminderService`, со счётом за сутки) и плашка в админке
- Хранится в `llm_settings` (`key = 'global_provider'`, `value = {"provider": …}`), кэш 15 с — действует без выката. Откат — переключить на Claude в админке или `UPDATE llm_settings SET value = '{"provider":"claude"}', updated_at = now() WHERE key = 'global_provider'`; откат кода — только после этого (строка переживает откат, и следующий выкат молча вернёт ту же модель)
- Порядок: проба мониторинга (`noFallback` без `provider`, `probe: true`) — Claude; личный выбор в карточке (`ai_profiles_consolidated.llm_provider` = `claude`/`qwen`/`kimi`) — он; «Как у всех» (NULL), привратники TG, фоновые задачи (`ClaudeCliService` без `provider`), ролики и clean-ask — рубильник; автоблог (редактор, отбор новостей) — всегда Claude (проверка 01.11: Qwen вместо JSON сохранял пост в файл; `BlogRelayClient.ask(…, { followSwitch: false })`); `agentReply` (рутины, план действий, поездки, звонки, проба качества) — личный выбор человека, иначе рубильник; гость пробы — рубильник без цепочки (недоступна до хода — стена «войдите»; новому гостю — до квоты проб, без ключа пробы и строки пробы)
- `noFallback`-вызовы при сбое окна не трогают; выбор рубильника пропускает модель «не отвечает» (только бэкенд — на релее выбранная всегда первой, см. спеку §4)
- Карточка: `GET/POST /webhook/admin/users/:userId/llm-provider` — `provider: 'default'|'claude'|'qwen'|'kimi'`, в ответе `effective` и `global`
- События: `claude_cli_call` и `chat_quality` — `selected` (модель не Claude) и `choice: user|global`; отказ CLI текстом — `claude_cli_call` с `ok: false` (стоимость в расходе остаётся); обзор расхода Claude (`ClaudeHealthService`) считает только `provider = claude`

### Tokens & Payments
- `GET /webhook/user/tokens/` — баланс токенов
- `POST /webhook/yookassa/create-payment` — создание платежа YooKassa
- `POST /webhook/yookassa/verify-payment` — проверка статуса платежа
- `POST /webhook/yookassa/notification` — webhook от YooKassa
- `POST /webhook/coupon/redeem` — активация купона

### Search & Compatibility
- `POST /webhook/search-mate` — поиск людей (стриминг NDJSON с search_result: JSON)
- `POST /webhook/analyze-compatibility` — анализ совместимости (стриминг markdown)

### Referral
- `POST /webhook/referral/register` — регистрация по реферальной ссылке `{slug}`
- `GET /webhook/referral/stats` — статистика лидера (commissions, referees, breakdown)

### Admin
- `POST /webhook/admin/coupons` — CRUD купонов `{action: list|create|update|delete}`
- `GET /webhook/admin/referral/stats` — полная статистика рефералов (summary + leaders)
- `POST /webhook/admin/referral` — управление рефералами `{action: create|toggle|mark_paid|mark_all_paid}`
- `GET /webhook/admin/products?q=&status=&kind=&periodDays=&includeTest=&includeArchived=` — «Сайты и боты»: продукты всех пользователей с владельцем, машиной, своим доменом и счётчиками ходов/токенов за период; архивные и тестовые — только по флагам; не больше 500 строк, `truncated: true` — подходящих больше (`AdminProductsService`)
- `GET /webhook/admin/products/:id?periodDays=` — карточка продукта (архивного и тестового тоже): `periodDays` (прижатый, как у списка), строка продукта за этот период, свой домен, последние 50 ходов (тексты обрезаны до 2000 знаков), 20 заданий. Гашение и снятие — прежние `POST /webhook/products/block|unblock {key}`

### Мониторинг Telegram-бота
- `GET /webhook/admin/monitoring/tech/tg-bot` — состояние доставки и обработки

Бот работает на webhook, а не на polling, поэтому здоровье доставки читается из
`getWebhookInfo` (`TgHealthService`, проба раз в 5 мин, результат пишется в
`synthetic_runs` сценарием `tg_webhook`). Алерты в общий Telegram-канал.

Roundtrip «написать боту и дождаться ответа» невозможен: бот не может писать
боту, нужна MTProto-сессия живого юзера. Вместо этого обработка проверяется по
`tg_bot_messages.answer_expected_at` — отметке, которую бот ставит сам, когда
решил ответить. Без неё детектор пришлось бы строить на «user-строка без
assistant-строки», а это ложная тревога на каждом групповом чате:
`persistUserMessage` сохраняет и те сообщения, которые бот игнорирует намеренно.

| ENV | Дефолт | Что делает |
|-----|--------|------------|
| `TG_UNANSWERED_ALERT_MIN` | 15 | Через сколько минут молчания чат считается зависшим |
| `TG_PENDING_UPDATES_MAX` | 20 | Порог очереди недоставленных апдейтов |
| `TG_WEBHOOK_ERROR_FRESH_MIN` | 30 | Насколько свежей должна быть ошибка доставки, чтобы алертить |
| `TG_HEALTH_ALERT_COOLDOWN_H` | 3 | Кулдаун повторного алерта |

⚠️ Свежесть synthetic («жив ли раннер на node-3») считается только по сценариям
из `RUNNER_SCENARIOS` в `src/monitoring/synthetic.service.ts` — положительному
списку того, что шлёт `scripts/synthetic-runner.js`. Сценарии, которые пишет сам
бэкенд (`tg_webhook`, `yookassa_shop`, `chat_quality_probe`), в подсчёт не входят
и вносить их никуда не нужно. До 23.10.2026 было наоборот — список исключений
`SYNTHETIC_IN_PROCESS_SCENARIOS`, и забытый в нём `chat_quality_probe` с 13.08
держал свежесть вечно в пороге: детектор не работал. Добавляя сценарий в раннер,
добавь его и в `RUNNER_SCENARIOS` — расхождение ловит `synthetic.stale.spec.ts`.

### Доставка алертов

Алерты идут двумя путями через одного бота `@linkeon_alert_bot`:
- **Prometheus/Alertmanager на node-3** (`/opt/observability`, конфиг не в git) —
  инфраструктура: узлы, блэкбокс-пробы my.linkeon.io, TLS.
- **Бэкенд** (`sendTelegramAlert`, чаты из `TELEGRAM_CHAT_ID`) — продуктовые сторожа.

С 09.08 по 23.10.2026 Alertmanager слал в личку, где бота заблокировали, и не
доставил ни одного алерта. Теперь `AlertDeliveryService` раз в 5 минут опрашивает
Prometheus по WireGuard и сообщает бэкенд-путём, если порвано звено
Prometheus → Alertmanager → Telegram (Prometheus не отвечает, Alertmanager выпал
из скрейпа, растёт `alertmanager_notifications_failed_total`), с перечнем
горящих page-алертов. Нужны скрейп-джобы `alertmanager` и `prometheus` (собственные
метрики) в `prometheus.yml` на node-3. Отбой «снова доходят» после сбоя доставки в
Telegram — только когда Alertmanager реально что-то отправил: отсутствие отказов
может значить, что отправлять было нечего.
Отказы доставки самого бэкенда пишутся в лог: `not delivered` в `pm2 logs linkeon-api`.

| ENV | Дефолт | Что делает |
|-----|--------|------------|
| `ALERT_DELIVERY_ALERT_AFTER` | 2 | Сколько проверок подряд (по 5 мин) до алерта |
| `ALERT_DELIVERY_REALERT_H` | 3 | Напоминание, пока сбой длится |

Synthetic-раннер шлёт отчёты на `SYNTHETIC_PUSH_URL` — на node-3 это
`http://10.10.0.1:3001/...` по WireGuard, мимо прокси, который он проверяет
(сценарий `site_reachable`). 23.10.2026 прокси лёг, и отчёты о его падении
ушли в тот же мёртвый прокси.

### Ответы бота алертов

`@linkeon_alert_bot` принимает вопросы только от админов Linkeon (Telegram привязан в профиле): в личке и в группах из `TELEGRAM_CHAT_ID`. В группе — `/ask@… вопрос` или реплай на сообщение бота. `/status` работает без модели; реплай на эскалацию — черновик с кнопками «Отправить пользователю», «Это вопрос боту», «Отмена»; `/close #…` закрывает тикет.

Вход включается только при `ALERT_BOT_WEBHOOK_URL` + `ALERT_BOT_WEBHOOK_SECRET`. На проде адрес — `https://linkeon.io/webhook/telegram/alert-bot/telegram`: прямой origin обязателен, потому что Telegram не может достучаться до `my.linkeon.io` через Selectel-прокси. Старый `/webhook/alert-bot/telegram` сохранён для совместимости. При старте бот не перезаписывает чужой webhook. Модель — локальный Claude CLI через общий рубильник и существующую аварийную цепочку, без отдельного Claude-only `noFallback`; встроенные инструменты выключены. Вопросы админов и результаты read-only ops-инструментов идут выбранной общей модели. Пять read-only MCP tools (`alerts`, `health`, `logs`, `stats`, `tickets`) живут на отдельном `127.0.0.1:ALERT_BOT_OPS_PORT`, снаружи недоступны; телефоны, id, почта и секреты маскируются. Ответ пользователю модель отправить не может.

| ENV | Дефолт | Что делает |
|-----|--------|------------|
| `ALERT_BOT_WEBHOOK_URL` | пусто | Полный HTTPS-адрес webhook; без него вход выключен |
| `ALERT_BOT_WEBHOOK_SECRET` | пусто | Секрет заголовка Telegram; без него вход выключен |
| `ALERT_BOT_MODEL` | `CHAT_MODEL` | Модель ответов |
| `ALERT_BOT_RATE_PER_HOUR` | 30 | Вопросов в час на админа |
| `ALERT_BOT_TIMEOUT_MS` | 180000 | Потолок хода CLI |
| `ALERT_BOT_OPS_PORT` | 3091 | Loopback-порт read-only MCP |
| `ALERT_BOT_REPAIR_ADMIN_TG_IDS` | пусто | Числовые Telegram ID repair-админов через запятую; пусто — repair полностью выключен |
| `ALERT_BOT_REPAIR_TIMEOUT_MS` | 3600000 | Потолок repair-хода CLI |
| `ALERT_BOT_REPAIR_RELAY_SSH` | `dv@5.101.115.184` | SSH-псевдоним хоста `relay` |
| `ALERT_BOT_REPAIR_TEST_SSH` | `dv@85.192.61.231` | SSH-псевдоним хоста `test` |

Ходы — `alert_bot_turns` (90 дней), апдейты — `alert_bot_updates` (7 дней), черновики — `alert_bot_ticket_drafts` (30 дней), отправленные алерты — `alert_messages` (30 дней). Деплой ждёт активные ходы через общий `activeStreams`. Если модель недоступна, бот отвечает видом сбоя и `/status`.

### Repair-контур бота алертов

Запуск — только по явной команде админа: `/fix <задача>` или реплай «исправь/почини» на состоявшийся ответ бота. Автоматически по алерту repair не запускается никогда.

- **Kill switch:** если `ALERT_BOT_REPAIR_ADMIN_TG_IDS` пуст или не задан, repair полностью выключен — записи не создаются и repair-tools не исполняются. Для отката снять env и штатно рестартнуть.
- **Доступ:** только по числовому Telegram `from.id` из allowlist, без привязки к Linkeon-аккаунту; username, имя группы и forwarded-сообщения права не дают. Не-админ получает короткий отказ без записи в БД.
- **Инструменты:** к пяти read-only ops tools добавляются три MCP tools — `repair_exec` (host `prod`/`relay`/`test`, команды произвольные; `relay` и `test` — только SSH, команды непрерываемые), `repair_job`, `repair_verify`. На каждый ход выдаётся отдельный capability-токен `scope=repair`, привязанный к админу, чату и turn; после финализации repair он бесполезен.
- **Права:** команды выполняются от сервисного пользователя API и его существующих SSH-ключей — это НЕ root, нового privileged-доступа нет.
- **Журнал:** таблицы `alert_bot_repairs` / `alert_bot_repair_jobs`, хранение 90 дней. Итоговый исход (`verified`/`unverified`/`failed`/`timeout`/`cancelled`/`interrupted`) вычисляет backend по журналу jobs; модель его переопределить не может. `verified` требует успешного `repair_verify` после последнего `exec` любого вида — модельный флаг `mutates` информационный и на исход не влияет.
- **`/stop`:** останавливает активный repair — новые команды запрещаются, модель прерывается; текущая удалённая SSH-команда завершается сама, при неподтверждённом исходе ремонт получает «Исход неизвестен».
- **Рестарт:** автоматического retry команд нет — после рестарта незавершённые команды помечаются `interrupted` и не перезапускаются (удалённый процесс мог продолжить работу).

Дизайн — `docs/superpowers/specs/2026-11-11-alert-bot-repair-design.md` (включая раздел «Фиксация расхождений реализации»).

### Календарь: упавший источник называется человеку (`src/calendar`, `src/trip`)

⚠️⚠️ **Подысточник, который не ответил, НЕЛЬЗЯ превращать в пустой список.** Недоступный
календарь и календарь без встреч выглядят на экране одинаково, и человек делает
единственный возможный вывод — «встреч нет». Владелец 28.12.2026 пропустил из-за этого
два совещания: рабочий Outlook молчал, а панель Pixel показывала обычный спокойный день.

Это второй раз. Первый был 11.10.2026 («в десктопе есть, телефон не видит», TalerID 429),
и тогда же в `TripService.getState` появился заслон: `allSettled` + поле `degraded`, где
упавший источник ОБЯЗАН быть назван. Но календарь был единственным источником, который не
умел падать — он глушил каждый свой подысточник внутри себя, обещание всегда «исполнено»,
и заслон его не видел. **Урок: заслон, мимо которого есть тихий путь, — не заслон;**
проверять надо не наличие механизма, а то, что КАЖДЫЙ источник умеет им воспользоваться.

Как устроено сейчас:
- `CalendarService.listEvents` опрашивает пять подысточников (`Личный календарь`,
  `Рабочий Outlook`, `Календарь по ссылке`, `TalerID`, `Встречи Linkeon`) и при отказе
  любого бросает `CalendarSourcesUnavailable` с **именами** упавших и `partial` — тем, что
  успели отдать остальные. Имена именно подысточников: слово «Календарь» человеку ничего
  не говорит, он не знает, что идти чинить
- `listEventsTolerant` (приватный) — для вызывающих, которым нечем показать сбой: проверка
  конфликтов перед созданием события и выгрузка за период остаются best-effort
- `ExchangeEwsConnector.listEvents` **бросает**. Прежний `catch { return [] }` не писал даже
  в журнал, поэтому пустота в логах ничего не доказывала
- `TripService.pick` раскрывает `sources` в `degraded` поимённо, а `partial` отдаёт БЕЗ
  пометки «данные от …»: это свежие события соседей, а не устаревший ответ упавшего
- Лаунчер: строка сбоя в панели дома стоит всегда, когда источник лёг (не только при пустом
  слоте — пропавшую встречу среди пришедших не заметно), и `home_sub_calm` («На сегодня всё
  спокойно») при упавшем источнике заменяется на `home_sub_degraded`

⚠️ **Имя источника — ещё не действие (30.12.2026).** Владелец, увидев починенное сообщение:
«не просто указание на проблему, но и на действия, которые я могу сделать, чтобы эту проблему
решить». «Рабочий Outlook» не отвечает на единственный его вопрос — идти вводить пароль или
просто ждать. Поэтому рядом с именем едут причина и действие:

- `CoPilotState.degradedDetails` — `{ kind, name, trouble, action }` рядом с прежним
  `degraded: string[]`. Старое поле остаётся намеренно: установленные сборки знают только его
- `trouble` — `auth` | `unreachable` | `rate_limited` | `unknown`; `action` — `signin` |
  `relink` | `none`. Таблица решений одна — `actionFor` в `calendar.service.ts`, её же зовёт
  `TripService` для своих источников
- ⚠️⚠️ **Действие предлагается ТОЛЬКО там, где оно человеческое.** Наш лимит, чужой сервер,
  непонятная причина → `none`. «Войди заново» там, где человеку делать нечего, — ложное
  задание: он теряет время и перестаёт верить сообщению, которое в следующий раз окажется
  настоящим. Лаунчер незнакомое `action` тоже считает за `none`
- `ExchangeRequestFailed` разбирает отказ curl ТАМ, где ещё виден код ответа, и уходит наружу
  коротким сообщением. Прежде в журнал валилась вся команда вместе с SOAP-конвертом, а отличить
  «не принял пароль» от «сервер не ответил» было нельзя. По тексту чужой ошибки не гадаем
- `GET /webhook/calendar/status` отдаёт у Exchange ещё и `server`: экран починки подставляет
  адрес и логин, человеку остаётся ввести ОДИН пароль
- Экран починки — `CalendarRepairActivity` в лаунчере (решение владельца: свой экран, не
  переход в браузер). Спека — `linkeon_launcher/docs/superpowers/specs/2026-12-30-calendar-source-repair-design.md`

### Реклама в VK у пользователя (`src/vk-ads-user`)

Человек подключает СВОЙ рекламный кабинет VK, ассистенты собирают черновик
кампании, а **в работу её переводит только нажатие человека** в кабинете
(Студия → вкладка «Реклама»). Спека — `docs/superpowers/specs/2026-12-17-vk-ads-for-users-design.md`
(в §12 — всё, что проверено живыми вызовами к VK), планы —
`docs/superpowers/plans/2026-12-1*-vk-ads-*.md`. Контур `src/vk-ads` (наш
собственный кабинет и Виртуальный маркетолог) к этому отношения не имеет.

- Ручки (JWT, пользователь только из подписи): `POST/GET/DELETE /webhook/vk-ads/account`
  (`?stopRunning=1` — остановить идущие кампании и отключить), `GET /webhook/vk-ads/dashboard`,
  `GET /webhook/vk-ads/drafts`, `GET /webhook/vk-ads/drafts/:id`,
  `POST /webhook/vk-ads/drafts/:id/launch` `{version, amountRub}`,
  `POST /webhook/vk-ads/drafts/:id/stop`, `DELETE /webhook/vk-ads/drafts/:id`
- Таблицы: `vk_ads_accounts` (ключи шифртекстом), `vk_user_ads_stats`,
  `vk_user_ads_meta`, `vk_ad_drafts` (черновик и его версия). Миграции 001–003
  применяет `VkAdsUserModule` при старте
- **Заслон запуска серверный.** `VkAdDraftService.confirm` — ОДИН `UPDATE … WHERE
  state='awaiting' AND version=$ AND amount_rub=$`: любая правка черновика
  поднимает `version` и стирает подтверждение, так что запустить можно только
  ровно то, что человек видел. Инструмента запуска у модели нет и быть не может
  — сторож `src/chat/chat-tools.ad-draft.spec.ts`
- **Деньги.** Потолок ставит сам VK полем `budget_limit` (= подтверждённая
  сумма). ⚠️ VK не принимает `budget_limit` и `budget_limit_day` одновременно
  («Can't set both…»), поэтому дневного предела нет вовсе
- **Всё создаётся со `status: 'blocked'`**; единственный платный переход —
  `blocked → active`, он отдельным и последним вызовом (`VkAdsLaunchService.launch`)
- ⚠️ Лимиты VK разные по ручкам (объявления — 4/мин, группы — 5/мин и 300/ч):
  сборка строго последовательная, с паузами. Три размера макета (256×256,
  1080×607, 607×1080) сервер делает сам из картинки агента через `sharp`
- Состояния кампаний сверяет ТОТ ЖЕ часовой тик статистики (`syncStates`):
  второй опрос упёрся бы в те же лимиты
- Инструмент агентам — `manage_ad_draft` (`show|set|add_creative|submit`), имя
  в белом списке релея `relay-agent/linkeon-mcp.mjs` (правка релея катится
  отдельно — `scripts/deploy-relay.sh`)
- ⚠️ **В VK ходить только через `VkAdsClient`, не своими `curl`.** У кабинета
  есть предел одновременных access-токенов: пять ручных запросов к
  `/oauth2/token.json` — и приложение получает `token_limit_exceeded`. Клиент
  это лечит сам (`token/delete.json` + перевыпуск, проверено живьём 21.12.2026),
  но пока лечится — живые запросы кабинета падают
- ⚠️⚠️ **Статистика VK запаздывает на ЧАСЫ (21.12.2026).** Кампания крутилась
  полтора часа и потратила 56,56 ₽, пока обе ручки — `statistics/banners/day` и
  поминутная `statistics/faststat/banners` — отдавали по ней нули (faststat при
  этом пишет в ответе `ago ≈ 96` секунд). Нули НЕ значат «показов нет»: признак
  работы — `delivery: delivering` у объекта, а не счётчик. На поиске
  несуществующей причины «нет показов» ушло полдня. Подробности — §13 спеки
- **Экран больше не отстаёт от своего же действия (22.12.2026).** Состояния
  кампаний по-прежнему приходят часовым тиком, но после СОБСТВЕННОГО действия
  человека кабинет переписывает состояние сразу: `launch`/`stop` возвращают
  номер плана, контроллер зовёт `VkAdsUserStatsService.markOwnAction`
  (`paused` / `active_idle`) — только после подтверждённого VK перехода.
  Собственное действие отмечать здесь, а не ждать тика; цифры (показы, расход)
  остаются часовыми, и у включённой кампании экран честно предупреждает об этом


### Misc
- `POST /webhook/imagegen` — генерация изображений (заглушка)
- `POST /webhook/scan-document` — сканирование документа (заглушка)

## Credentials (на сервере ~/spirits_back/.env)
- `DATABASE_URL` — PostgreSQL local
- `REDIS_URL` — Redis local
- `NEO4J_URI` / `NEO4J_PASSWORD` — Neo4j Docker
- `JWT_SECRET` — JWT signing
- `RELAY_FS_SALT` — соль ключа папки хода на релее (`fs_key`, `src/chat/linkeon-relay-fields.ts`); у прода и стенда свои; смена переименует папки новых ходов (старые ссылки живут)
- `OPENROUTER_API_KEY` — OpenRouter для LLM
- `SMSAERO_LOGIN` / `SMSAERO_API_KEY` — SMS Aero
- `YOOKASSA_SHOP_ID` / `YOOKASSA_SECRET_KEY` — YooKassa
- `DEBUG_SMS_CODES=true` — debug endpoint для SMS кодов
- `DEBUG_SECRET` — секрет заголовка `X-Debug-Secret` для `/webhook/debug/*` (≥32 знаков; без него debug-ручки выключены; дописывается `deploy.sh`)
- `SMTP_HOST=185.4.75.22` / `SMTP_PORT=2525` — email (exim4 relay, `ssh root@185.4.75.22`)

## SMTP (email magic-link)

- **Сервер:** `185.4.75.22` (`ssh root@185.4.75.22`), exim4
- **Порт:** `2525` (25/465/587 заблокированы на уровне ISP с прод-сервера 212.113.106.202; port 2525 open — добавлен вручную в `/etc/exim4/exim4.conf.template`)
- **Relay nets:** `212.113.106.202` (прод), `85.192.61.231` (test) — прописаны в `relay_from_hosts` прямо в `/etc/exim4/exim4.conf.template` (строка `hostlist relay_from_hosts = 127.0.0.1 : 212.113.106.202 : 85.192.61.231`). `dc_relay_nets` в `update-exim4.conf.conf` — НЕ применяется к шаблону, не использовать.
- **TLS:** self-signed сертификат, в `email.service.ts` стоит `tls: { rejectUnauthorized: false }`
- **ВАЖНО:** на сервере ещё есть `/etc/exim4/update.exim.conf` — отдельный конфиг для другого домена/аккаунта (s17514494.fastvps-server.com). Не трогать.

## Важные особенности
- Системный промпт каждого ассистента включает контекст платформы и список всех ассистентов
- Профиль обогащается данными из Neo4j (values, beliefs, desires, intents, interests, skills)
- Chat history хранится в `custom_chat_history` (individual rows: session_id, sender_type, agent, content)
- Token accounting scheduler: `@Cron('*/5 * * * * *')`, enum: pending/processing/completed/failed
- Реферальная система: 2 уровня комиссий, commissions в `referral_commissions`
- Аватарки и изображения раздаются из `/static/` через Nginx (файлы в `~/spirits_back/public/`)

## 📋 Tasks — операционная память пользователя (cross-agent)

Каждый юзер имеет автоматически создаваемые **задачи** — структурированный контекст текущих и прошлых проектов/обязательств. **Все ассистенты видят все задачи** одного юзера и могут продолжать работу с того места, где её бросил другой ассистент.

**Таблицы** (миграция [src/tasks/migrations/001_tasks.sql](src/tasks/migrations/001_tasks.sql) применяется в `TasksService.onModuleInit`):
- `tasks` — id (uuid), user_id, title, summary, claudemd, claudemd_locked, status (`active|archived|done`), last_active_at, embedding (`double precision[]` 256-dim), created_at, updated_at
- `task_events` — id (bigserial), task_id, kind (`user_message|agent_response|note|milestone|decision|status_change`), content, agent_id, created_at

**Структура задачи**:
- `claudemd` — стабильная инструкция/manual задачи (цель, контекст, участники, ограничения). Перезаписывается редко.
- `summary` — текущее «где мы сейчас» (1-3 предложения). Регенерится после каждого значимого события.
- `task_events` — append-only timeline: что произошло, кем, когда.

**Auto-extract** ([TasksService.extractFromTurn](src/tasks/tasks.service.ts)): после каждой пары `human+ai` в chat history (`setImmediate` рядом с `consolidateFromChat`) делается 1 LLM-вызов Haiku 4.5 (~$0.001) который возвращает одно из:
- `none` — реплика бытовая
- `append` — про существующую задачу: добавить event, обновить summary, опционально переписать claudemd (если `claudemd_locked=false`)
- `create` — новая задача: title/summary/claudemd/первый event

**Context injection** ([TasksService.buildContextForPrompt](src/tasks/tasks.service.ts)): перед каждым chat-turn'ом в system_prompt инжектится:
1. **Активные задачи** — топ-5 по cosine между embedding юзер-сообщения и task.embedding (или по recency если OPENAI_API_KEY отсутствует). Только `title + summary`.
2. **Архивные задачи (recall)** — топ-3 archived с cosine ≥ 0.62 к текущему сообщению. Авто-всплытие старых проектов когда юзер «помнишь, мы делали X?».

**Cron** ([scheduler/task-archiver.service.ts](src/scheduler/task-archiver.service.ts)): `0 30 04 * * *` (04:30 UTC) переводит active задачи без событий >60 дней в `archived`. **Задачи никогда не удаляются** — archived доступны через recall и admin drawer.

**Admin endpoints** ([tasks.controller.ts](src/tasks/tasks.controller.ts)):
- `GET /webhook/admin/users/:phone/tasks` — список всех задач юзера (active first, потом archived/done)
- `GET /webhook/admin/tasks/:taskId?limit=N` — полный объект задачи + последние N событий

**Admin UI** ([UserActivityDrawer.tsx](src/components/admin/UserActivityDrawer.tsx)): секция «Задачи» в drawer'е юзера показывает список с статус-pill'ами и `claudemd_locked` бейджем; click на задачу раскрывает inline её `claudemd` + timeline событий.

**Стоимость per turn**: +1 Haiku 4.5 call (~$0.001) + 1 OpenAI embedding (~$0.00002 при text-embedding-3-large dim=256). Не блокирует ответ юзеру (всё в `setImmediate`).

**Что вне scope текущей реализации**:
- User-facing UI для управления задачами (rename / merge / archive вручную)
- LLM-tool `get_task(id)` — пока инжектится только title+summary, полный claudemd видит только админ через drawer
- Follow-up reminders («N дней нет активности по задаче — напомнить?»)
- `claudemd_locked=true` существует в схеме, но UI для блокировки manual-а пока нет — выставлять напрямую через UPDATE


## ➕ Добавление нового ассистента

Каждый ассистент = одна строка в таблице `agents`. UI берёт список из `GET /webhook/agents`, никаких отдельных шагов на фронте делать не нужно.

### Обязательные поля при INSERT в `agents`

| Поле | Зачем |
|------|-------|
| `name` | **Технический идентификатор** (snake_case, уникальный). Используется в `chat.service.ts` для роутинга и в `changeAgentOnServer` на фронте. После создания **не меняется**. |
| `display_name` | Что видит пользователь (`Юлия`, `Михаил`). Если совпадает с `name` — можно не задавать, fallback на `name`. |
| `description` | **Критично** — попадает в системный промпт ВСЕХ остальных ассистентов через блок «Коллеги-ассистенты в Linkeon» ([chat.service.ts:538](src/chat/chat.service.ts#L538)). Без этого описания коллеги не смогут представить нового сотрудника пользователю. Формат: «Юрист — помогает разобраться в правовых вопросах». |
| `system_prompt` | Персональный prompt — характер, методики, ограничения, тон. Используется в `streamUniversalAgent` после блока «Персона и инструкции ассистента». |
| `category` | `business` / `personal` / `assistant` / `smm` — определяет в каком разделе UI группируется (см. `AssistantSelection.tsx`). |

### Дополнительные шаги

1. **Аватарка**: положить квадратный JPEG (рекомендуем 1024×1024, < 500 KB) в `~/spirits_back/public/agent-avatars/<id>.jpg`. Раздаётся через `/webhook/0cdacf32-7bfd-4888-b24f-3a6af3b5f99e/agent/avatar/<id>`. Если меняешь аватарку существующего ассистента — bump `DB_VERSION` в `spirits_front/src/utils/avatarCache.ts` чтобы IndexedDB-кеш у клиентов очистился.

2. **Если у ассистента нестандартный pipeline** (как Юля с in-process MCP tools и Claude Agent SDK через OAuth): добавить ветку в `chat.service.ts` `streamChat()` по `agent.name === '<your_name>'` ДО fallback на `streamUniversalAgent`. Пример: блок `if (agent?.name === 'smm_producer')` на line ~96.

3. **Знание о новом ассистенте у коллег — автоматическое** (из его `description` поля). Никаких ручных правок в существующих system_prompt'ах делать не нужно. Это гарантирует [chat.service.ts:538-557](src/chat/chat.service.ts#L538-L557) — на каждом запросе перечитывается список из БД.

### Smoke-проверка

После добавления:
```bash
curl -s https://my.linkeon.io/webhook/agents | jq '.[] | select(.name == "<your_name>")'
# Должно вернуть запись с display_name + description + category.
```
И через любого другого ассистента в чате спросить «расскажи про <display_name>» — он должен корректно представить новичка.


## 📞 Голосовая инфраструктура

**Свой LiveKit SFU** работает на прод-хосте как контейнер `livekit-dozvon`
(исторический номер, поднят 16.04.2026). Конфиг и процедура применения —
`infra/livekit/`. Переменные бэкенда: `LIVEKIT_URL` (default
`ws://localhost:7880`), `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`.

**Модуль `dozvon` удалён 25.08.2026** — обзвон не работал с апреля, ручка
приёма записи была без авторизации. Таблицы `dozvon_calls` и
`dozvon_campaigns` оставлены: 53 исторических звонка, их читает дашборд
мониторинга.

**Историческая справка (не актуально, проверено 25.08.2026).** Раньше здесь
был раздел про общую инфраструктуру обзвона с Taler ID: LiveKit на
`167.172.181.34`, SIP-транк через Asterisk на Selectel, рекордер на :3100.
Ничего из этого больше нет — бокс с июля принадлежит постороннему, Asterisk
демонтирован 22.06.2026. Если встретишь ссылки на эти адреса в старых
документах или задачах — они мертвы.

Голосовые звонки ассистенту — см. `docs/superpowers/specs/2026-08-25-voice-call-roman-design.md`.

**Память разговора** — две спеки: `2026-11-14-roman-recall-design.md` (инструмент `recall`:
заметки и итоги звонков) и `2026-12-10-recall-depth-design.md` (v2: дословные куски
расшифровок и переписки, витрина в своём бюджете). ⚠️ Правило точки «Чистого листа» здесь
несимметрично и легко нарушить по невнимательности: **пересказ остаётся, дословное
отсекается** — итоги звонков и заметки точкой не режутся (решение владельца 17.11), а всё
дословное режется, как «Из переписки».
