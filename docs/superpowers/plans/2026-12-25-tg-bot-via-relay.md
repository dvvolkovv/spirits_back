# Telegram-бот через релей (этап 1) — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ассистент в Telegram умеет то же, что в веб-чате: ход идёт через релей с теми же инструментами и песочницей, файлы приходят документами, картинки — фото, видео — очередью; личка с ботом и веб-чат — один разговор.

**Architecture:** новый публичный метод `ChatService.runChannelTurn` — ход релея для внешнего канала: промпт целиком от вызывающего, вложения, файлы на выходе, стоимость хода по формуле веба, учёт идущих ходов кабинета. `TgRelayTurnService` собирает ход Telegram: личка — через `buildUploadHandoff` (та же сессия, лента и папка хода, что у веба), группа — своя сессия `tg_<id>_<ассистент>_<язык>`. `TgBotService` выбирает путь по переключателю `tg_bot_settings.relay_mode` и доставляет результат. Права на личные инструменты — в подписи токенов инструментов, запрет — на бэке.

**Tech Stack:** NestJS 10, TypeScript, PostgreSQL (`pg`), jest + ts-jest; фронт — React 18, vitest, i18next.

**Спека:** `docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md` (ветка `feat/tg-bot-via-relay`). Каждая задача ссылается на её разделы.

---

## Как работать с этим планом

**Рабочая копия бэка:** `~/Downloads/spirits_back/.worktrees/tg-bot-via-relay` (ветка `feat/tg-bot-via-relay`, от `origin/main` `aee49856`). Ниже все пути бэка — относительно неё. Фронт — отдельный репозиторий, задача 18.

**Тесты бэка — только на ноде `dv@85.192.61.231`** (решение владельца: мак не тянет). Код туда — через `git push`, клон ставится на sha, не на ветку. Внутри воркдерева jest без флага находит 0 тестов (`testPathIgnorePatterns` содержит `/.worktrees/`), поэтому на ноде — свой клон.

Один раз (задача 0) заводится функция `tnode` и база `tg_relay_spec`. Дальше в каждой задаче:

```bash
tnode '<регулярка путей тестов>'
```

Правило прогона: сначала красный коммит с тестом (`test(...): ... (красный)` — так принято в репозитории), прогон → FAIL; затем код, коммит, прогон → PASS. В выводе jest обязательно смотреть строку `Tests:` — `0 total` или `Pattern: … 0 matches` значит, что тесты не нашлись, а не что всё зелёное.

**Типы jest не проверяет** (`isolatedModules`, ts-jest транспайлит). После задач, меняющих сигнатуры, — `tsc` дельтой против базовой линии (задача 0, шаг 4).

**Коммиты** — на ветку `feat/tg-bot-via-relay`, сообщение по-русски в стиле репозитория, в конце:

```
Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
```

---

## Карта файлов

Бэк (`spirits_back`):

| Файл | Что | Задача |
|---|---|---|
| `src/chat/migrations/001_custom_chat_history_channel.sql` | колонка `channel` ленты | 1 |
| `src/chat/chat-history-channel.schema.ts` | применяет миграцию при старте | 1 |
| `src/chat/chat.module.ts` | провайдер схемы | 1 |
| `src/chat/chat.service.ts` | `saveChannelRow`, `channel` в `getChatHistory`; `runChannelTurn`, `waitConversationIdle` | 2, 8 |
| `src/admin/admin.service.ts`, `src/insights/insights-collect.service.ts`, `src/retention/retention-sql.ts` | веб-ветки сводок без строк лички | 3 |
| `src/mcp/linkeon-tool.token.ts`, `src/chat/linkeon-relay-fields.ts` | канал и права в токене инструментов | 4 |
| `src/mcp/linkeon-tool-access.ts` (новый), `src/mcp/mcp.controller.ts` | запрет личных и инструментов этапа 2 | 5 |
| `src/chat/products-relay-fields.ts`, `src/mcp/products-mcp.controller.ts` | канал продуктов, набор Telegram | 6 |
| `src/chat/chat-files/relay-links.ts` | `parseLinkLine` | 7 |
| `src/chat/relay-stream-collector.ts` (новый) | разбор потока релея | 7 |
| `src/tg-bot/migrations/005_tg_bot_settings.sql`, `src/tg-bot/tg-relay-settings.ts` (новый) | переключатель | 9 |
| `src/tg-bot/tg-relay-reply.ts` (новый) | текст без разметки, картинки, видео | 10 |
| `src/tg-bot/tg-i18n.ts` | три строки × 7 языков | 11 |
| `src/chat/platform-guide.ts` | вариант блока «Linkeon» для релея | 12 |
| `src/tg-bot/tg-relay-prompt.ts` (новый), `src/tg-bot/tg-router.service.ts` | промпт группы, доступ к данным роутера | 13 |
| `src/tg-bot/tg-relay-files.ts` (новый) | какие файлы чата уходят на релей | 14 |
| `src/tg-bot/tg-relay-turn.service.ts` (новый) | сборка хода Telegram | 14 |
| `src/tg-bot/tg-billing.service.ts` | `tokensForRelayTurn` | 15 |
| `src/tg-bot/tg-bot.service.ts`, `src/tg-bot/tg-bot.module.ts` | выбор пути, доставка, списание, запись | 16, 17 |
| `CLAUDE.md` | раздел о переключателе | 19 |
| `src/platform-kb/articles/studio-bots.ts` | справка после `on` | 22 |

Фронт (`spirits_front`): `src/components/chat/ChannelBadge.tsx` (новый), `ChatInterface.tsx`, `src/i18n/locales/*.json` — задача 18.

---

### Task 0: Подготовка — клон на ноде, база для живых тестов, базовая линия tsc

**Files:** нет изменений в репозитории.

- [ ] **Step 1: Свой клон бэка на ноде**

```bash
ssh dv@85.192.61.231 'test -d ~/ci/tg-relay || git clone -q git@github.com:dvvolkovv/spirits_back.git ~/ci/tg-relay; cd ~/ci/tg-relay && git fetch -q origin && git checkout -q --detach origin/main && source ~/.nvm/nvm.sh && npm ci --silent 2>&1 | tail -3; git log -1 --format=%h'
```

Expected: последняя строка — sha `origin/main` (`aee49856` или новее). `npm ci`, не `pnpm install`: в корне бэка лежит брошенный `pnpm-lock.yaml`, с ним сборка не та.

- [ ] **Step 2: База для тестов против живого Postgres**

```bash
ssh dv@85.192.61.231 'createdb -h /var/run/postgresql tg_relay_spec 2>&1 | grep -v "already exists"; psql -h /var/run/postgresql -d tg_relay_spec -Atc "select current_database()"'
```

Expected: `tg_relay_spec`. Эта база — только для спеков: они делают `DROP COLUMN` и `TRUNCATE`. Никогда не указывать в `PROVISIONING_PG_URL` боевую или тестовую базу стенда.

- [ ] **Step 3: Функция `tnode` в оболочке мака**

Выполнить в той оболочке, где идёт работа (в каждой новой — заново):

```bash
tnode() {
  local W=~/Downloads/spirits_back/.worktrees/tg-bot-via-relay
  git -C "$W" push -q origin HEAD:feat/tg-bot-via-relay || return 1
  local SHA; SHA=$(git -C "$W" rev-parse HEAD)
  ssh dv@85.192.61.231 "cd ~/ci/tg-relay && git fetch -q origin && git checkout -q --detach $SHA && source ~/.nvm/nvm.sh && \
    (git diff --quiet $SHA~1 $SHA -- package-lock.json 2>/dev/null || npm ci --silent) && \
    PROVISIONING_PG_URL='postgresql:///tg_relay_spec?host=/var/run/postgresql' \
    npx jest --testPathPattern='$1' --testPathIgnorePatterns='/node_modules/' 2>&1 | tail -60"
}
```

- [ ] **Step 4: Базовая линия tsc**

```bash
ssh dv@85.192.61.231 'cd ~/ci/tg-relay && source ~/.nvm/nvm.sh && npx tsc --noEmit -p tsconfig.json 2>&1 | grep "^src/" | sort > ~/ci/tg-relay-tsc-base.txt; wc -l < ~/ci/tg-relay-tsc-base.txt'
```

Expected: число строк предсуществующих ошибок (около сотни — норма репозитория). Проверка дельты в задачах ниже:

```bash
ssh dv@85.192.61.231 'cd ~/ci/tg-relay && source ~/.nvm/nvm.sh && npx tsc --noEmit -p tsconfig.json 2>&1 | grep "^src/" | sort | comm -13 ~/ci/tg-relay-tsc-base.txt -'
```

Expected после каждой задачи: пусто (новых ошибок нет).

---

### Task 1: Колонка `custom_chat_history.channel`

Спека, раздел 1а «Лента». Таблица горячая, миграция идёт при каждом старте API — форма из `src/tokens/migrations/002_backfill_spend_history.sql`: один `DO`, транзакционный advisory lock, `lock_timeout`, DDL только если колонки нет.

**Files:**
- Create: `src/chat/migrations/001_custom_chat_history_channel.sql`
- Create: `src/chat/chat-history-channel.schema.ts`
- Modify: `src/chat/chat.module.ts:32`
- Test: `src/chat/chat-history-channel.schema.spec.ts`, `src/chat/chat-history-channel.pg.spec.ts`

- [ ] **Step 1: Тесты**

`src/chat/chat-history-channel.schema.spec.ts`:

```ts
import * as fs from 'fs';
import * as path from 'path';
import { CHAT_HISTORY_CHANNEL_MIGRATION, ChatHistoryChannelSchema } from './chat-history-channel.schema';

const SQL = fs.readFileSync(path.join(__dirname, 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION), 'utf8');

describe('миграция custom_chat_history.channel', () => {
  it('один DO: advisory lock, lock_timeout и ALTER только при отсутствии колонки', () => {
    expect(SQL).toMatch(/DO \$\$/);
    expect(SQL).toMatch(/pg_advisory_xact_lock\(hashtext\('chat\/001_custom_chat_history_channel'\)\)/);
    expect(SQL).toMatch(/set_config\('lock_timeout', '5s', true\)/);
    expect(SQL).toMatch(/table_schema = current_schema\(\)/);
    expect(SQL).toMatch(/column_name = 'channel'/);
    expect(SQL).toMatch(/ADD COLUMN channel varchar\(16\)/);
    expect(SQL).not.toMatch(/CREATE INDEX/);
  });

  it('onModuleInit применяет файл', async () => {
    const pg = { query: jest.fn(async () => ({ rows: [] })) };
    await new ChatHistoryChannelSchema(pg as any).onModuleInit();
    expect(pg.query).toHaveBeenCalledWith(SQL);
  });

  it('сбой миграции не глотается — без колонки приложение не стартует', async () => {
    const pg = { query: jest.fn(async () => { throw new Error('canceling statement due to lock timeout'); }) };
    await expect(new ChatHistoryChannelSchema(pg as any).onModuleInit()).rejects.toThrow('lock timeout');
  });
});
```

`src/chat/chat-history-channel.pg.spec.ts`:

```ts
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { CHAT_HISTORY_CHANNEL_MIGRATION } from './chat-history-channel.schema';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SQL = fs.readFileSync(path.join(__dirname, 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION), 'utf8');
// Своя схема: другие живые спеки в той же базе создают custom_chat_history
// своего вида и идут параллельно. Миграция работает в current_schema().
const SCHEMA = 'tgrelay_chat_channel';

maybe('custom_chat_history.channel против живого Postgres', () => {
  jest.setTimeout(30_000);
  let pool: Pool;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await admin.end();
    pool = new Pool({ connectionString: PG, max: 4, options: `-c search_path=${SCHEMA}` });
    await pool.query(`CREATE TABLE IF NOT EXISTS custom_chat_history (
      id serial PRIMARY KEY, session_id text NOT NULL, sender_type varchar(10) NOT NULL, agent integer,
      content text NOT NULL, created_at timestamptz DEFAULT now(),
      message_type varchar(20) NOT NULL DEFAULT 'text', tokens_used integer DEFAULT 0)`);
  });
  beforeEach(async () => { await pool.query('ALTER TABLE custom_chat_history DROP COLUMN IF EXISTS channel'); });
  afterAll(async () => { await pool.end(); });

  it('добавляет колонку, повторный старт проходит', async () => {
    await pool.query(SQL);
    await pool.query(SQL);
    const r = await pool.query(
      `SELECT data_type, character_maximum_length FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'custom_chat_history' AND column_name = 'channel'`,
    );
    expect(r.rows[0]).toEqual({ data_type: 'character varying', character_maximum_length: 16 });
  });

  it('за открытой записью ждёт не дольше lock_timeout и падает', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`INSERT INTO custom_chat_history (session_id, sender_type, content) VALUES ('x_1', 'human', 'hold')`);
      const started = Date.now();
      await expect(pool.query(SQL)).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('когда колонка уже есть — открытая запись старту не мешает', async () => {
    await pool.query(SQL);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`INSERT INTO custom_chat_history (session_id, sender_type, content) VALUES ('x_1', 'human', 'hold')`);
      await expect(pool.query(SQL)).resolves.toBeDefined();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
cd ~/Downloads/spirits_back/.worktrees/tg-bot-via-relay
git add src/chat/chat-history-channel.schema.spec.ts src/chat/chat-history-channel.pg.spec.ts
git commit -q -m "test(chat): колонка канала в ленте (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/chat/chat-history-channel'
```

Expected: FAIL — `Cannot find module './chat-history-channel.schema'`.

- [ ] **Step 3: Миграция**

`src/chat/migrations/001_custom_chat_history_channel.sql`:

```sql
-- Канал строки ленты веб-чата: NULL — веб, 'telegram' — личка Telegram-бота,
-- которая ведёт тот же разговор, что и веб-чат (спека
-- docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md, раздел 1а).
--
-- Файл выполняется при КАЖДОМ старте API (ChatHistoryChannelSchema). Таблица
-- горячая, поэтому всё — в одном DO: транзакционный advisory lock от двух
-- одновременных стартов, lock_timeout 5 с и ALTER только если колонки ещё нет.
-- Иначе каждый старт вставал бы за открытыми записями в очередь на
-- ACCESS EXCLUSIVE (ловушка src/tokens/migrations/002_backfill_spend_history.sql).
-- Колонка без DEFAULT — ALTER меняет только каталог, таблицу не переписывает.
-- Схема — current_schema() (в API это public): так живой спек проверяет файл
-- в своей схеме, не задевая чужие спеки той же базы.
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('chat/001_custom_chat_history_channel'));
  PERFORM set_config('lock_timeout', '5s', true);
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'custom_chat_history' AND column_name = 'channel'
  ) THEN
    ALTER TABLE custom_chat_history ADD COLUMN channel varchar(16);
  END IF;
END
$$;
```

- [ ] **Step 4: Сервис схемы**

`src/chat/chat-history-channel.schema.ts`:

```ts
import { Injectable, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';

export const CHAT_HISTORY_CHANNEL_MIGRATION = '001_custom_chat_history_channel.sql';

/**
 * Колонка custom_chat_history.channel: NULL — веб, 'telegram' — личка
 * Telegram-бота, которая ведёт тот же разговор, что и веб-чат (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 1а).
 *
 * Миграция при старте, как у ContextResetModule: без колонки лента, запись
 * лички и сводки падали бы на SQL, поэтому сбой не глотается — приложение не
 * поднимается, pm2 перезапустит, и миграция повторится.
 */
@Injectable()
export class ChatHistoryChannelSchema implements OnModuleInit {
  constructor(private readonly pg: PgService) {}

  async onModuleInit(): Promise<void> {
    await this.migrate();
  }

  async migrate(): Promise<void> {
    // .sql в dist не копируется (nest-cli.json) — второй путь ведёт в src:
    // после сборки файл лежит в dist/chat, и «..» ровно два.
    const candidates = [
      path.join(__dirname, 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION),
      path.join(__dirname, '..', '..', 'src', 'chat', 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION),
    ];
    const file = candidates.find((c) => fs.existsSync(c));
    if (!file) throw new Error(`chat migration ${CHAT_HISTORY_CHANNEL_MIGRATION} not found`);
    await this.pg.query(fs.readFileSync(file, 'utf8'));
  }
}
```

- [ ] **Step 5: Провайдер в модуле**

`src/chat/chat.module.ts`: импорт и провайдер.

```ts
import { ChatHistoryChannelSchema } from './chat-history-channel.schema';
```

Строка `providers` (сейчас стр. 32) становится:

```ts
  providers: [ChatService, ChatToolsService, ChatFileStore, ChatFilesService, ThumbnailService, CostGrowthService, ActionPlansService, ChatFileAccountDeletionAdapter, ChatHistoryChannelSchema],
```

- [ ] **Step 6: Зелёный прогон и коммит**

```bash
git add src/chat/migrations/001_custom_chat_history_channel.sql src/chat/chat-history-channel.schema.ts src/chat/chat.module.ts
git commit -q -m "feat(chat): колонка channel в custom_chat_history — для лички Telegram

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/chat/chat-history-channel'
```

Expected: PASS, `Tests: 6 passed` (3 из `.schema.spec`, 3 из `.pg.spec`). Если `.pg.spec` показан как skipped — не задан `PROVISIONING_PG_URL`, перепроверить `tnode`.

---

### Task 2: Запись строки ленты из канала и `channel` в выдаче истории

Спека, раздел 1а «Лента» и «Фронт». Отдельный метод, а не правка `saveUserMessageRow`/`saveAssistantMessageRow`: их SQL и позиции параметров сверяют существующие спеки.

**Files:**
- Modify: `src/chat/chat.service.ts` (после `saveAssistantMessageRow`, ~стр. 3895; `getChatHistory`, ~стр. 4366)
- Test: `src/chat/chat.service.channel-history.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { ChatService } from './chat.service';

jest.mock('../common/telegram-alert', () => ({
  sendTelegramAlert: jest.fn(async () => {}),
  sendTelegramPayload: jest.fn(async () => {}),
}));

function makeService(rows: any[] = []) {
  const calls: { sql: string; params: any[] }[] = [];
  const pg = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/FROM custom_chat_history/.test(sql)) return { rows };
      return { rows: [] };
    }),
  };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  const svc = new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined,
  );
  return { svc, calls };
}

describe('лента: строки из Telegram', () => {
  it('saveChannelRow пишет канал, ту же сессию пары и gate на живой аккаунт', async () => {
    const { svc, calls } = makeService();
    await svc.saveChannelRow('79990001122', '12', 'ai', 'ответ', 'telegram', 720);
    const ins = calls.find((c) => /INSERT INTO custom_chat_history/.test(c.sql))!;
    expect(ins.sql).toMatch(/\(session_id, sender_type, agent, content, message_type, tokens_used, channel\)/);
    expect(ins.sql).toMatch(/WHERE EXISTS \(SELECT 1 FROM user_id u WHERE u\.internal_id = \$7 AND u\.state = 'active'\)/);
    expect(ins.params).toEqual(['79990001122_12', 'ai', 12, 'ответ', 720, 'telegram', '79990001122']);
  });

  it('свой ассистент пользователя — agent NULL, ключ сессии с custom:', async () => {
    const { svc, calls } = makeService();
    await svc.saveChannelRow('u1', 'custom:5', 'human', 'идея', 'telegram');
    const ins = calls.find((c) => /INSERT INTO custom_chat_history/.test(c.sql))!;
    expect(ins.params).toEqual(['u1_custom:5', 'human', null, 'идея', 0, 'telegram', 'u1']);
  });

  it('getChatHistory отдаёт channel у строк Telegram и не добавляет поле веб-строкам', async () => {
    const t = new Date('2026-12-25T10:00:00Z');
    const { svc } = makeService([
      { id: 2, sender_type: 'ai', content: 'b', created_at: t, tokens_used: 5, channel: 'telegram' },
      { id: 1, sender_type: 'human', content: 'a', created_at: t, tokens_used: 0, channel: null },
    ]);
    const { messages } = await svc.getChatHistory('u1', '12');
    expect(messages[0]).not.toHaveProperty('channel');
    expect(messages[1]).toMatchObject({ id: '2', type: 'assistant', channel: 'telegram' });
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/chat/chat.service.channel-history.spec.ts
git commit -q -m "test(chat): строки ленты из Telegram (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/chat/chat.service.channel-history'
```

Expected: FAIL — `svc.saveChannelRow is not a function`.

- [ ] **Step 3: Метод `saveChannelRow`**

В `src/chat/chat.service.ts` сразу после метода `saveAssistantMessageRow`:

```ts
  /**
   * Строка ленты веб-чата из другого канала. Личка Telegram-бота — тот же
   * разговор, что и веб (спека 2026-12-25-tg-bot-via-relay, раздел 1а):
   * сессия пары та же, `channel` отличает строки в ленте и в сводках.
   * Отдельно от saveUserMessageRow/saveAssistantMessageRow: их SQL и позиции
   * параметров сверяют существующие спеки. Gate на живой аккаунт — тот же
   * (Task 11), userId — последним параметром.
   */
  async saveChannelRow(
    userId: string,
    assistantId: string,
    role: 'human' | 'ai',
    content: string,
    channel: 'telegram',
    tokensUsed = 0,
  ): Promise<void> {
    const agentNum = /^\d+$/.test(assistantId) ? parseInt(assistantId, 10) : null;
    await this.pg.query(
      `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type, tokens_used, channel)
       SELECT $1, $2, $3, $4, 'text', $5, $6
       WHERE EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $7 AND u.state = 'active')`,
      [`${userId}_${assistantId}`, role, agentNum, content, tokensUsed, channel, userId],
    );
  }
```

- [ ] **Step 4: `channel` в `getChatHistory`**

Заменить тело запроса и маппинг в `getChatHistory`:

```ts
    const res = await this.pg.query(
      `SELECT id, sender_type, content, created_at, tokens_used, channel FROM custom_chat_history
       WHERE session_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [sessionId, limit + 1, offset],
    );
    const hasMore = res.rows.length > limit;
    const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const messages = rows.reverse().map(r => ({
      id: String(r.id),
      type: r.sender_type === 'human' ? 'user' : 'assistant',
      content: r.content,
      timestamp: r.created_at,
      tokensUsed: r.tokens_used || 0,
      // Пометка «из Telegram» в ленте (спека 2026-12-25-tg-bot-via-relay, 1а).
      // У веб-строк поля нет вовсе: historyMerge.ts сверяет строки целиком.
      ...(r.channel ? { channel: r.channel } : {}),
    }));
```

- [ ] **Step 5: Зелёный прогон, соседние спеки ленты, коммит**

```bash
git add src/chat/chat.service.ts
git commit -q -m "feat(chat): saveChannelRow и channel в истории ленты

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/chat/chat\.(service\.channel-history|history|service\.history)'
```

Expected: PASS. Затем шире — всё, что трогает историю: `tnode 'src/chat/chat\.'` — число упавших не больше, чем на `origin/main` (сверить тем же прогоном на `origin/main`, если что-то красное).

---

### Task 3: Сводки не считают сообщение лички дважды

Спека, раздел 1а «Двойной счёт». Личка пишется в обе таблицы; веб-ветки сводок берут из `custom_chat_history` только веб (`channel IS NULL`), Telegram-ветки по-прежнему читают `tg_bot_messages`. `NOT EXISTS` в `admin.service.ts` (~стр. 550) смотрит только наличие — не трогаем.

**Files:**
- Modify: `src/admin/admin.service.ts` (`getUserActivity`: дневной ряд ~стр. 1903, лента активности ~стр. 2102)
- Modify: `src/insights/insights-collect.service.ts:89-96` (`web`)
- Modify: `src/retention/retention-sql.ts` (веб-ветки обоих сегментов)
- Test: `src/admin/admin.user-activity-channel.spec.ts`, `src/insights/insights-collect.channel.spec.ts`, `src/retention/retention-sql.channel.spec.ts`

- [ ] **Step 1: Тесты**

`src/admin/admin.user-activity-channel.spec.ts`:

```ts
import * as fs from 'fs';
import * as path from 'path';

/**
 * getUserActivity складывает веб (custom_chat_history) и Telegram
 * (tg_bot_messages). Личка с 2026-12 пишется в обе (спека
 * 2026-12-25-tg-bot-via-relay, 1а) — веб-ветки обязаны брать только веб.
 */
const src = fs.readFileSync(path.join(__dirname, 'admin.service.ts'), 'utf8');

function methodBody(name: string): string {
  const start = src.indexOf(`  async ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const rest = src.slice(start + 10);
  const next = rest.search(/\n  (?:private |public |protected )?(?:async )?[A-Za-z_]+\(/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('getUserActivity: строки лички не считаются дважды', () => {
  it('обе веб-ветки фильтруют channel IS NULL', () => {
    const webBranches = methodBody('getUserActivity')
      .split('UNION ALL')
      .filter((part) => /FROM custom_chat_history/.test(part));
    expect(webBranches).toHaveLength(2);
    for (const b of webBranches) expect(b).toMatch(/channel IS NULL/);
  });
});
```

`src/insights/insights-collect.channel.spec.ts`:

```ts
import { InsightsCollectService } from './insights-collect.service';

describe('«Затыки недели»: веб-разговоры без строк лички', () => {
  it('web() берёт из ленты только веб — личку собирает telegram()', async () => {
    const pg = { query: jest.fn(async () => ({ rows: [] })) };
    const svc = Object.create(InsightsCollectService.prototype);
    (svc as any).pg = pg;
    await (svc as any).web([new Date(0), new Date()], new Map());
    const sql = String((pg.query as jest.Mock).mock.calls[0][0]);
    expect(sql).toMatch(/FROM custom_chat_history h/);
    expect(sql).toMatch(/h\.channel IS NULL/);
  });
});
```

`src/retention/retention-sql.channel.spec.ts`:

```ts
import { CURIOUS_SEGMENT_SQL, GENERAL_SEGMENT_SQL } from './retention-sql';

describe('сегменты возврата: веб-ветка — только веб', () => {
  it.each([
    ['общий', GENERAL_SEGMENT_SQL],
    ['любопытные', CURIOUS_SEGMENT_SQL],
  ])('%s: строки лички не попадают в веб-ветку', (_n, sql) => {
    const webBranch = sql.split('UNION ALL')[0];
    expect(webBranch).toMatch(/FROM custom_chat_history\s+WHERE sender_type='human' AND channel IS NULL/);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/admin/admin.user-activity-channel.spec.ts src/insights/insights-collect.channel.spec.ts src/retention/retention-sql.channel.spec.ts
git commit -q -m "test(stats): сводки без двойного счёта лички (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(admin\.user-activity-channel|insights-collect\.channel|retention-sql\.channel)'
```

Expected: FAIL в трёх файлах — нет `channel IS NULL`.

- [ ] **Step 3: Правки SQL**

`src/admin/admin.service.ts`, дневной ряд запросов (в `getUserActivity`):

```sql
             FROM custom_chat_history
             WHERE session_id LIKE $1 || '\\_%' ESCAPE '\\'
               AND sender_type = 'human'
               AND channel IS NULL
               AND created_at >= now() - make_interval(days => $2)
```

Там же, лента активности:

```sql
           FROM custom_chat_history c
           LEFT JOIN agents a ON a.id = c.agent
           WHERE c.session_id LIKE $1 || '\\_%' ESCAPE '\\'
             AND c.channel IS NULL
```

Над каждой правкой — комментарий в стиле файла:

```ts
             -- channel IS NULL: личка Telegram с 2026-12 пишется и сюда, и в
             -- tg_bot_messages (спека 2026-12-25-tg-bot-via-relay, 1а); её
             -- считает Telegram-ветка ниже.
```

`src/insights/insights-collect.service.ts`, в `web()`:

```ts
        WHERE h.created_at >= $1 AND h.created_at < $2 AND h.message_type = 'text'
          AND h.channel IS NULL
          AND ${liveUserSql(`split_part(h.session_id, '_', 1)`)}
```

`src/retention/retention-sql.ts`: в веб-ветке `GENERAL_SEGMENT_SQL`

```sql
    FROM custom_chat_history
   WHERE sender_type='human' AND channel IS NULL AND ${UID}
```

и в веб-ветке `CURIOUS_SEGMENT_SQL`

```sql
      FROM custom_chat_history
     WHERE sender_type='human' AND channel IS NULL AND ${UID}
```

- [ ] **Step 4: Зелёный прогон и соседние спеки**

```bash
git add src/admin/admin.service.ts src/insights/insights-collect.service.ts src/retention/retention-sql.ts
git commit -q -m "fix(stats): веб-ветки сводок без строк лички Telegram

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(src/admin|src/insights|src/retention)'
```

Expected: PASS трёх новых; остальное в этих каталогах — как на `origin/main` (live-специи без базы — skipped).

- [ ] **Step 5 (добавлено после ревью задачи 1): удаление аккаунта стирает и строки лички в ленте**

Спека, раздел 1а «Двойной счёт», требует теста, что колонка `channel` не мешает удалению аккаунта. Удаление ленты — `deleteOwnedCoreRows` в `src/profile/profile-account-deletion.adapter.ts:~77` (по префиксу сессии, канал не смотрит) — строки лички (та же сессия `${userId}_${assistantId}`) должны уходить вместе с веб-строками. Живой спек `src/profile/profile-account-deletion.pg.spec.ts`:

1. После `CREATE TABLE custom_chat_history (...)` (стр. ~336-356, «дословно 001_core_schema.sql») применить настоящую миграцию колонки — так схема спека совпадает с продом:

```ts
    // Колонка канала (спека 2026-12-25-tg-bot-via-relay, 1а) — настоящей миграцией, как на проде.
    await pool.query(readFileSync(join(__dirname, '..', 'chat', 'migrations', '001_custom_chat_history_channel.sql'), 'utf8'));
```

(импорты `readFileSync`/`join` — проверь, есть ли уже в файле; если нет — добавить из `fs`/`path`.)

2. Рядом с `seedHistory` — помощник для строки лички:

```ts
  async function seedTelegramHistory(userId: string, content: string): Promise<void> {
    await pool.query(
      `INSERT INTO custom_chat_history (session_id, sender_type, content, message_type, channel)
       VALUES ($1,'human',$2,'text','telegram')`,
      [`${userId}_12`, content],
    );
  }
```

3. В тесте «explicit core immediate очищает полный срез…» после строк `seedHistory(...)`:

```ts
    // Личка Telegram в общей ленте (спека 2026-12-25-tg-bot-via-relay, 1а) — та же сессия, уходит вместе с веб-строками.
    await seedTelegramHistory(USER, 'идея из Telegram');
    await seedTelegramHistory(OTHER, 'чужая идея из Telegram');
```

и после существующей проверки `expect(await rows(\`SELECT session_id FROM custom_chat_history ORDER BY session_id\`))...` заменить её ожидание на учёт чужой строки лички:

```ts
    expect(await rows(
      `SELECT session_id, channel FROM custom_chat_history ORDER BY session_id, channel NULLS FIRST`))
      .toEqual([
        { session_id: `${COLLISION}_12`, channel: null },
        { session_id: `${OTHER}_12`, channel: null },
        { session_id: `${OTHER}_12`, channel: 'telegram' },
      ]);
```

(`historyCount(USER) === 0` выше уже покрывает и строку лички пользователя.)

Прогон: `tnode 'src/profile/profile-account-deletion'` — PASS, живой спек не skipped. Коммит отдельный: `test(account-deletion): строки лички в ленте уходят при удалении аккаунта`.

---

### Task 4: Канал и права в токене инструментов Linkeon

Спека, раздел 3 «Запрет — на бэке». По образцу `src/products/product-tool.token.ts`: поля в подписи, у старого токена — `web`/`full`, срок Telegram — 2 часа (у хода бота таймаута нет).

**Files:**
- Modify: `src/mcp/linkeon-tool.token.ts`
- Modify: `src/chat/linkeon-relay-fields.ts:57-66`
- Test: `src/mcp/linkeon-tool.token.channel.spec.ts`

- [ ] **Step 1: Тест**

```ts
import * as jwt from 'jsonwebtoken';
import { LINKEON_TOOL_TOKEN_TYPE, signLinkeonToolToken, verifyLinkeonToolToken } from './linkeon-tool.token';
import { linkeonRelayFields } from '../chat/linkeon-relay-fields';

const SECRET = process.env.JWT_SECRET || 'default_secret_change_me';
const ttl = (t: string) => { const p: any = jwt.decode(t); return p.exp - p.iat; };

describe('токен инструментов Linkeon: канал и права', () => {
  it('по умолчанию — веб, все права, 30 минут; поля в подписи не пишутся', () => {
    const t = signLinkeonToolToken('u1');
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'web', scope: 'full' });
    expect(ttl(t)).toBe(30 * 60);
    const p: any = jwt.decode(t);
    expect(p.channel).toBeUndefined();
    expect(p.scope).toBeUndefined();
  });

  it('Telegram — 2 часа, права guest едут в подписи', () => {
    const t = signLinkeonToolToken('u1', { channel: 'telegram', scope: 'guest' });
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'guest' });
    expect(ttl(t)).toBe(2 * 60 * 60);
  });

  it('незнакомое значение в подписи — отказ', () => {
    const bad = jwt.sign({ userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, channel: 'sms' }, SECRET, { expiresIn: 60 });
    expect(() => verifyLinkeonToolToken(bad)).toThrow(/канал/);
    const bad2 = jwt.sign({ userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, scope: 'admin' }, SECRET, { expiresIn: 60 });
    expect(() => verifyLinkeonToolToken(bad2)).toThrow(/права/);
  });

  it('незнакомый канал при выпуске — ошибка в коде, вечный токен не выпускается', () => {
    expect(() => signLinkeonToolToken('u1', { channel: 'sms' as any })).toThrow(/канал/);
  });

  it('linkeonRelayFields передаёт канал и права в токен', () => {
    const f = linkeonRelayFields('u1', 'tg_1_12_ru', { channel: 'telegram', scope: 'guest' });
    expect(verifyLinkeonToolToken(f.linkeon_token)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'guest' });
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/mcp/linkeon-tool.token.channel.spec.ts
git commit -q -m "test(mcp): канал и права в токене инструментов (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/mcp/linkeon-tool.token'
```

Expected: FAIL новых тестов (старые `linkeon-tool.token.spec.ts` — PASS).

- [ ] **Step 3: Токен**

`src/mcp/linkeon-tool.token.ts` — заменить блок от `const TTL_SECONDS` до конца файла:

```ts
/**
 * Канал хода и права (спека 2026-12-25-tg-bot-via-relay, раздел 3). Едут в
 * подписи по той же причине, что пользователь: поле запроса пишет модель.
 *   channel — web (по умолчанию) | telegram;
 *   scope   — full (по умолчанию) | guest: без личных инструментов владельца —
 *             ход Telegram, где пишет не владелец или в чате есть посторонние.
 * Значения по умолчанию в подпись не пишутся: токен без полей — прежний.
 */
export type LinkeonToolChannel = 'web' | 'telegram';
export type LinkeonToolScope = 'full' | 'guest';
const CHANNELS: readonly string[] = ['web', 'telegram'];
const SCOPES: readonly string[] = ['full', 'guest'];

export interface LinkeonToolTokenOpts {
  channel?: LinkeonToolChannel;
  scope?: LinkeonToolScope;
}

export interface LinkeonToolClaims {
  userId: string;
  channel: LinkeonToolChannel;
  scope: LinkeonToolScope;
}

/**
 * Сколько живёт токен — по каналу. web: дольше любого хода (веб — до 10 минут
 * с продолжениями, agentReply — 5) и заметно короче суток. telegram: у хода
 * бота таймаута нет (прогресс виден статусом в чате), 2 часа — как у токена
 * продуктов того же канала.
 */
const TTL_SECONDS: Record<LinkeonToolChannel, number> = {
  web: 30 * 60,
  telegram: 2 * 60 * 60,
};

function secret(): string {
  return process.env.JWT_SECRET || 'default_secret_change_me';
}

/** Прежний секрет на время его смены — как в JwtService. */
function previousSecret(): string | null {
  return process.env.JWT_SECRET_PREVIOUS || null;
}

export function signLinkeonToolToken(userId: string, opts: LinkeonToolTokenOpts = {}): string {
  if (!userId || typeof userId !== 'string') {
    throw new Error('Токен хода без пользователя не выпускается');
  }
  const channel = opts.channel ?? 'web';
  // Незнакомый канал — отказ: без срока jwt.sign выпустил бы вечный токен.
  const ttl = TTL_SECONDS[channel];
  if (!ttl) throw new Error(`Неизвестный канал: ${channel}`);
  if (opts.scope != null && !SCOPES.includes(opts.scope)) throw new Error(`Неизвестные права: ${opts.scope}`);
  const payload: Record<string, string> = { userId, type: LINKEON_TOOL_TOKEN_TYPE };
  if (channel !== 'web') payload.channel = channel;
  if (opts.scope === 'guest') payload.scope = 'guest';
  return jwt.sign(payload, secret(), { expiresIn: ttl });
}

/** Пользователь, канал и права из подписи — или исключение: звать инструмент нечем. */
export function verifyLinkeonToolToken(token: string): LinkeonToolClaims {
  let payload: any;
  try {
    payload = jwt.verify(token, secret());
  } catch (e) {
    // Токен, выпущенный до смены секрета, доживает свой срок; просроченный — нет.
    const prev = previousSecret();
    if (!prev || e instanceof jwt.TokenExpiredError) throw e;
    payload = jwt.verify(token, prev);
  }
  if (payload?.type !== LINKEON_TOOL_TOKEN_TYPE) {
    throw new Error(`Неверный тип токена: ${payload?.type}`);
  }
  const userId = payload?.userId;
  if (!userId || typeof userId !== 'string') {
    throw new Error('В токене нет пользователя');
  }
  // Незнакомое значение подписать могли только мы сами — это ошибка в коде: отказ.
  const channel = payload.channel ?? 'web';
  if (!CHANNELS.includes(channel)) throw new Error(`Неизвестный канал в токене: ${channel}`);
  const scope = payload.scope ?? 'full';
  if (!SCOPES.includes(scope)) throw new Error(`Неизвестные права в токене: ${scope}`);
  return { userId, channel, scope };
}
```

- [ ] **Step 4: Поля релея**

`src/chat/linkeon-relay-fields.ts`:

```ts
import { LinkeonToolTokenOpts, signLinkeonToolToken } from '../mcp/linkeon-tool.token';
```

и функция:

```ts
/**
 * opts — канал и права хода (спека 2026-12-25-tg-bot-via-relay, раздел 3):
 * едут в подписи токена. Без opts — веб и все права, как раньше.
 */
export function linkeonRelayFields(userId: string, sessionKey: string, opts: LinkeonToolTokenOpts = {}): LinkeonRelayFields {
  const base = (process.env.BACKEND_URL || 'https://my.linkeon.io').replace(/\/$/, '');
  const fields: LinkeonRelayFields = {
    linkeon_token: signLinkeonToolToken(userId, opts),
    linkeon_mcp_url: `${base}/webhook/mcp/linkeon`,
  };
  const fsKey = relayFsKey(sessionKey);
  if (fsKey) fields.fs_key = fsKey;
  return fields;
}
```

- [ ] **Step 5: Зелёный прогон, все спеки токена и полей, коммит, tsc**

```bash
git add src/mcp/linkeon-tool.token.ts src/chat/linkeon-relay-fields.ts
git commit -q -m "feat(mcp): канал и права в токене инструментов Linkeon

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(src/mcp/linkeon-tool|linkeon-fields|linkeon-relay-fields)'
```

Expected: PASS. Затем дельта tsc (задача 0, шаг 4) — пусто.

---

### Task 5: Запрет личных инструментов и инструментов этапа 2

Спека, раздел 3. Посторонний (`scope=guest`) не получает календарь, рутины, черновики рекламы; в Telegram (`channel=telegram`) на этапе 1 выключены `manage_routine` и `propose_calendar_event` — им нужны кнопки и доставка в Telegram.

**Files:**
- Create: `src/mcp/linkeon-tool-access.ts`
- Modify: `src/mcp/mcp.controller.ts` (тип `McpCaller` стр. 25, `caller`, `listTools`, `makeServer`, `callTool`)
- Test: `src/mcp/mcp.controller.access.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { McpController } from './mcp.controller';
import { signLinkeonToolToken } from './linkeon-tool.token';
import { GUEST_DENIAL, TELEGRAM_STAGE2_DENIAL, linkeonToolDenial } from './linkeon-tool-access';

function makeController() {
  const tools = { executeTool: jest.fn(async () => ({ ok: true, data: 'готово' })) };
  const problems = { reportFromTool: jest.fn() };
  const ctrl = new McpController(tools as any, problems as any, {} as any);
  return { ctrl, tools };
}
const bearer = (opts: any) => `Bearer ${signLinkeonToolToken('u1', opts)}`;
const textOf = (r: any) => JSON.parse(r.content[0].text);

describe('инструменты Linkeon: что кому можно', () => {
  it('чистая функция: guest без личного, telegram без этапа 2, веб — всё', () => {
    expect(linkeonToolDenial('read_calendar', { channel: 'telegram', scope: 'guest' })).toBe(GUEST_DENIAL);
    expect(linkeonToolDenial('manage_ad_draft', { channel: 'telegram', scope: 'guest' })).toBe(GUEST_DENIAL);
    expect(linkeonToolDenial('manage_routine', { channel: 'telegram', scope: 'full' })).toBe(TELEGRAM_STAGE2_DENIAL);
    expect(linkeonToolDenial('propose_calendar_event', { channel: 'telegram', scope: 'full' })).toBe(TELEGRAM_STAGE2_DENIAL);
    expect(linkeonToolDenial('read_calendar', { channel: 'telegram', scope: 'full' })).toBeNull();
    expect(linkeonToolDenial('generate_image', { channel: 'telegram', scope: 'guest' })).toBeNull();
    expect(linkeonToolDenial('manage_routine', { channel: 'web', scope: 'full' })).toBeNull();
  });

  it('посторонний: календарь отклонён, инструмент не вызывается, в поддержку не пишется', async () => {
    const { ctrl, tools } = makeController();
    const r = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest' }), 'read_calendar', {});
    expect(r.isError).toBe(true);
    expect(textOf(r)).toEqual({ ok: false, error: GUEST_DENIAL });
    expect(tools.executeTool).not.toHaveBeenCalled();
  });

  it('владелец в Telegram: рутина — этап 2, календарь читается', async () => {
    const { ctrl, tools } = makeController();
    const denied = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'full' }), 'manage_routine', { action: 'list' });
    expect(textOf(denied).error).toBe(TELEGRAM_STAGE2_DENIAL);
    const ok = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'full' }), 'read_calendar', { days: 7 });
    expect(ok.isError).toBe(false);
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'read_calendar', { days: 7 });
  });

  it('картинка — посторонним тоже: платит владелец, как сейчас маркеры', async () => {
    const { ctrl, tools } = makeController();
    await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest' }), 'generate_image', { prompt: 'кот' });
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'generate_image', { prompt: 'кот' });
  });

  it('tools/list показывает только доступное', () => {
    const { ctrl } = makeController();
    const names = (claims: any) => ctrl.listTools(claims).map((t: any) => t.name);
    expect(names({ channel: 'web', scope: 'full' })).toEqual(expect.arrayContaining(['manage_routine', 'read_calendar']));
    expect(names({ channel: 'telegram', scope: 'full' })).not.toContain('manage_routine');
    expect(names({ channel: 'telegram', scope: 'full' })).toContain('read_calendar');
    expect(names({ channel: 'telegram', scope: 'guest' })).not.toContain('read_calendar');
    expect(names({ channel: 'telegram', scope: 'guest' })).toContain('generate_image');
  });

  it('listTools без аргумента — прежний полный список веба', () => {
    const { ctrl } = makeController();
    expect(ctrl.listTools().map((t: any) => t.name)).toContain('manage_routine');
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/mcp/mcp.controller.access.spec.ts
git commit -q -m "test(mcp): запрет личных инструментов и этапа 2 в Telegram (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/mcp/mcp.controller'
```

Expected: FAIL — нет модуля `./linkeon-tool-access`.

- [ ] **Step 3: Правила доступа**

`src/mcp/linkeon-tool-access.ts`:

```ts
import { LinkeonToolClaims } from './linkeon-tool.token';

/**
 * Что можно ходу по каналу и правам токена (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 3). Запрет — здесь, на бэке:
 * промпт можно уговорить, подпись токена — нет.
 */

/** Личное хозяйство владельца: его расписание, календарь, черновики рекламы. */
export const PERSONAL_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'manage_routine',
  'propose_calendar_event',
  'read_calendar',
  'manage_ad_draft',
]);

/**
 * В Telegram — этап 2: событию календаря нужны кнопки подтверждения, рутине —
 * доставка в Telegram-чат (сейчас только веб и push).
 */
export const TELEGRAM_STAGE2_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'manage_routine',
  'propose_calendar_event',
]);

export const GUEST_DENIAL =
  'Этот инструмент доступен только владельцу бота в его личном разговоре. Ответь без него.';
export const TELEGRAM_STAGE2_DENIAL =
  'В Telegram этот инструмент пока недоступен — он есть в веб-чате Linkeon (my.linkeon.io). Предложи человеку сделать это там.';

/** Текст отказа для модели или null, если инструмент этому ходу можно. */
export function linkeonToolDenial(name: string, claims: Pick<LinkeonToolClaims, 'channel' | 'scope'>): string | null {
  if (claims.scope === 'guest' && PERSONAL_LINKEON_TOOLS.has(name)) return GUEST_DENIAL;
  if (claims.channel === 'telegram' && TELEGRAM_STAGE2_LINKEON_TOOLS.has(name)) return TELEGRAM_STAGE2_DENIAL;
  return null;
}
```

- [ ] **Step 4: Контроллер**

`src/mcp/mcp.controller.ts`:

Импорт:

```ts
import { LinkeonToolClaims, verifyLinkeonToolToken } from './linkeon-tool.token';
import { linkeonToolDenial } from './linkeon-tool-access';
```

(строку `import { verifyLinkeonToolToken } from './linkeon-tool.token';` заменить первой.)

Тип вызывающего (стр. 25):

```ts
export type McpCaller = LinkeonToolClaims;
```

`caller`:

```ts
  private caller(authHeader?: string): McpCaller {
    const raw = (authHeader || '').replace(/^Bearer\s+/i, '').trim();
    if (!raw) throw new UnauthorizedException('Нет токена');
    try {
      return verifyLinkeonToolToken(raw);
    } catch (e: any) {
      throw new UnauthorizedException(`Токен не принят: ${e?.message}`);
    }
  }
```

`listTools`:

```ts
  /**
   * tools/list: схемы инструментов, доступных этому ходу (linkeon-tool-access.ts) —
   * пользователь и права в подписи токена, аргумента userId нет. Вынесено из
   * makeServer ради проверяемости. Без claims — полный список веба.
   */
  listTools(claims: Pick<LinkeonToolClaims, 'channel' | 'scope'> = { channel: 'web', scope: 'full' }) {
    return CHAT_TOOLS.filter((t) => linkeonToolDenial(t.name, claims) === null).map((t) => {
      const schema: any = t.input_schema ?? {};
      const properties: Record<string, any> = { ...(schema.properties ?? {}) };
      const required: string[] = [...(schema.required ?? [])];
      return { name: t.name, description: t.description, inputSchema: { type: 'object' as const, properties, required } };
    });
  }
```

`makeServer` — первая строка тела и обработчик списка:

```ts
    const claims = this.caller(authHeader);
    ...
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools(claims) }));
```

(строку `this.caller(authHeader);` заменить на `const claims = this.caller(authHeader);`, комментарий над ней поправить: «Проверка токена и права хода: без токена — 401 до того, как поднимется сервер».)

`callTool` — начало тела до вызова инструмента:

```ts
  async callTool(authHeader: string | undefined, name: string, args: any) {
    const claims = this.caller(authHeader);
    const { userId } = claims;
    // userId из аргументов выбрасывается ЯВНО (как в products-mcp.controller.ts):
    // пользователь — только из подписи, поле модели не значит ничего.
    const { userId: argUserId, ...toolArgs } = args ?? {};
    if (argUserId) this.logger.warn(`mcp: userId в аргументах проигнорирован, tool=${String(name).slice(0, 64)}`);
    // Права хода (спека 2026-12-25-tg-bot-via-relay, раздел 3): отказ — модели,
    // а не в поддержку: это не сбой инструмента.
    const denial = linkeonToolDenial(String(name), claims);
    if (denial) {
      this.logger.log(`tools/call ${name} отклонён: channel=${claims.channel} scope=${claims.scope}`);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: denial }) }], isError: true };
    }
    this.logger.log(`tools/call ${name} userId=${userId}`);
    const result: any = await this.tools.executeTool(userId, name, toolArgs);
```

(дальше — без изменений.)

- [ ] **Step 5: Зелёный прогон всех спеков `src/mcp`, коммит, tsc**

```bash
git add src/mcp/linkeon-tool-access.ts src/mcp/mcp.controller.ts
git commit -q -m "feat(mcp): права хода — личное только владельцу, этап 2 в Telegram выключен

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/mcp/'
```

Expected: PASS, включая прежние `mcp.controller.spec.ts`, `mcp.controller.routes.spec.ts`, `mcp.controller.problem-report.spec.ts` (форму `caller` они не проверяют). Дельта tsc — пусто.

---

### Task 6: Продукты: канал Telegram и его набор инструментов

Спека, раздел 3. Ход Telegram через релей получает токен продуктов с каналом `telegram`. Набор Telegram с полными правами — как у веба (поиск файлов, заметки, страница по ссылке); с `scope=help` — справка и страница по ссылке (у релея WebFetch выключен, страница не личное).

Побочный эффект на старом локальном пути (`off`): модель увидит в MCP больше инструментов, но вызвать сможет только названные в `allowedTools` — остальные CLI в `-p` отклонит. Старый путь уходит после `on`.

**Files:**
- Modify: `src/chat/products-relay-fields.ts`
- Modify: `src/mcp/products-mcp.controller.ts` (`toolsFor`, ~стр. 106-124)
- Test: `src/mcp/products-mcp.telegram-relay.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { verifyProductToolToken } from '../products/product-tool.token';
import { productsRelayFields } from '../chat/products-relay-fields';
import { ProductsMcpController } from './products-mcp.controller';

const ctrl = Object.create(ProductsMcpController.prototype) as ProductsMcpController;
const names = (channel: any, opts: any = {}) => ctrl.listTools(channel, opts).map((t: any) => t.name);

describe('продукты в ходе Telegram через релей', () => {
  it('productsRelayFields подписывает канал telegram', () => {
    const f = productsRelayFields('u1', { client: 'telegram', scope: 'help' }, 'telegram');
    const c = verifyProductToolToken(f.products_token);
    expect(c.channel).toBe('telegram');
    expect(c.scope).toBe('help');
  });

  it('без канала — веб, как раньше', () => {
    expect(verifyProductToolToken(productsRelayFields('u1').products_token).channel).toBe('web');
  });

  it('Telegram с полными правами — набор веба', () => {
    expect(names('telegram')).toEqual(names('web'));
    expect(names('telegram')).toEqual(expect.arrayContaining(['manage_product', 'find_files', 'open_page', 'report_problem', 'linkeon_help']));
  });

  it('Telegram с правами help — справка и страница по ссылке, ничего личного', () => {
    expect(names('telegram', { scope: 'help' }).sort()).toEqual(['linkeon_help', 'open_page']);
  });

  it('веб с правами help — по-прежнему одна справка', () => {
    expect(names('web', { scope: 'help' })).toEqual(['linkeon_help']);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/mcp/products-mcp.telegram-relay.spec.ts
git commit -q -m "test(products): канал telegram у релея (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/mcp/products-mcp'
```

Expected: FAIL новых тестов.

- [ ] **Step 3: Поля продуктов**

`src/chat/products-relay-fields.ts`:

```ts
import { ProductToolChannel, ProductToolTokenOpts, signProductToolToken } from '../products/product-tool.token';
```

```ts
/**
 * channel — канал хода в подписи (он же product_turns.channel и срок токена).
 * По умолчанию web; ход Telegram через релей (спека 2026-12-25-tg-bot-via-relay)
 * передаёт 'telegram'.
 */
export function productsRelayFields(
  userId: string,
  opts: ProductToolTokenOpts = {},
  channel: ProductToolChannel = 'web',
): { products_token: string; products_mcp_url: string } {
  const base = (process.env.BACKEND_URL || 'https://my.linkeon.io').replace(/\/$/, '');
  return {
    products_token: signProductToolToken(userId, channel, opts),
    products_mcp_url: `${base}/webhook/mcp/products`,
  };
}
```

- [ ] **Step 4: Набор Telegram**

`src/mcp/products-mcp.controller.ts`, `toolsFor` целиком:

```ts
  /**
   * Инструменты по токену. Справка — всем. По токену с областью help (ход
   * Telegram, где пишет не владелец или в чате есть посторонние) — справка, а
   * в Telegram ещё страница по ссылке: такие ходы идут через релей, у релея
   * WebFetch с 11.11.2026 выключен, а страница — не личное. Продукты, файлы
   * владельца и сообщения в поддержку от имени постороннего — нельзя.
   * С 2026-12 ход Telegram с полными правами идёт через релей и получает тот
   * же набор, что веб (спека 2026-12-25-tg-bot-via-relay, раздел 3).
   */
  private toolsFor(c: Pick<ProductToolClaims, 'channel' | 'client' | 'scope'>) {
    const help = linkeonHelpTool(this.clientOf(c));
    if (c.scope === 'help') return c.channel === 'telegram' ? [OPEN_PAGE_TOOL, help] : [help];
    // Комментарий к загрузке — только при включённой памяти загрузок
    // (CHAT_UPLOADS_ENABLED): без флага реестр не пишется, и комментировать нечего.
    const notes = process.env.CHAT_UPLOADS_ENABLED === 'true' ? [NOTE_FILE_TOOL] : [];
    return [...PRODUCT_TOOLS, FIND_FILES_TOOL, ...notes, OPEN_PAGE_TOOL, REPORT_PROBLEM_TOOL, help];
  }
```

- [ ] **Step 5: Прежние спеки — под новое правило**

Три спека закрепляли прежнее решение «поиск файлов, заметки и страница по ссылке — только в вебе». Оно меняется осознанно (спека 2026-12-25, раздел 3), правки ожиданий:

`src/mcp/products-mcp.controller.spec.ts` — тест «Telegram: продукты, сообщение в поддержку и справка — поиск файлов и open_page в боте не включены» заменить на:

```ts
  // С 2026-12 ход Telegram с полными правами идёт через релей и получает набор
  // веба (спека 2026-12-25-tg-bot-via-relay, раздел 3).
  it('Telegram с полными правами — набор веба', () => {
    const { ctrl } = make();
    expect(ctrl.listTools('telegram').map((t: any) => t.name)).toEqual(ctrl.listTools('web').map((t: any) => t.name));
  });
```

там же тест «find_files с токеном Telegram — отказ, поиск не зовётся» заменить на:

```ts
  it('find_files с токеном Telegram: полные права — поиск владельца, область help — отказ', async () => {
    const { ctrl, files, tool } = make();
    await ctrl.callTool(`Bearer ${signProductToolToken('79030169187', 'telegram')}`, { query: 'x' }, 'find_files');
    expect(files.searchForUser).toHaveBeenCalledWith('79030169187', expect.objectContaining({ query: 'x' }));
    files.searchForUser.mockClear();
    const r: any = await ctrl.callTool(
      `Bearer ${signProductToolToken('79030169187', 'telegram', { scope: 'help' })}`, { query: 'x' }, 'find_files',
    );
    expect(r.ok).toBe(false);
    expect(files.searchForUser).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });
```

там же в `describe('справка linkeon_help')` тест «по токену help показывается только справка»:

```ts
    it('по токену help — справка, а в Telegram ещё страница по ссылке', () => {
      const { ctrl } = make();
      expect(ctrl.listTools('telegram', { scope: 'help' }).map((t: any) => t.name)).toEqual(['open_page', 'linkeon_help']);
      expect(ctrl.listTools('web', { scope: 'help' }).map((t: any) => t.name)).toEqual(['linkeon_help']);
    });
```

и в тесте «токен с областью help — сервер отдаёт только linkeon_help» последнюю проверку:

```ts
      expect(names).toEqual(['open_page', 'linkeon_help']);
```

(название теста — «токен Telegram с областью help — сервер отдаёт справку и страницу по ссылке»).

`src/mcp/products-mcp.note-file.spec.ts` — тест «Telegram и область help: note_file нет (бот — очередь 2)»:

```ts
    it('Telegram с полными правами — как веб; область help — без note_file', () => {
      const { ctrl } = make();
      expect(ctrl.listTools('telegram').map((t: any) => t.name)).toEqual(ctrl.listTools('web').map((t: any) => t.name));
      expect(ctrl.listTools('telegram', { scope: 'help' }).map((t: any) => t.name)).toEqual(['open_page', 'linkeon_help']);
    });
```

тест «токен Telegram — отказ, сервис не зовётся»:

```ts
    it('токен Telegram с полными правами — как веб: сервис зовётся', async () => {
      const { ctrl, uploads } = make();
      await ctrl.callTool(bearer('telegram'), { file_id: FILE_ID, note: 'текст' }, 'note_file');
      expect(uploads.setNote).toHaveBeenCalled();
    });
```

`src/mcp/products-mcp.open-page.spec.ts` — тест «Telegram и область help: open_page нет»:

```ts
    it('open_page: Telegram — да (и с областью help), веб с областью help — нет', () => {
      const { ctrl } = make();
      expect(ctrl.listTools('telegram').map((t: any) => t.name)).toContain('open_page');
      expect(ctrl.listTools('web', { scope: 'help' }).map((t: any) => t.name)).toEqual(['linkeon_help']);
      expect(ctrl.listTools('telegram', { scope: 'help' }).map((t: any) => t.name)).toEqual(['open_page', 'linkeon_help']);
    });
```

в тесте «через настоящий MCP-сервер…» строку про Telegram:

```ts
      expect(await names(bearer('telegram'))).toContain('open_page');
```

(название — «через настоящий MCP-сервер: веб и Telegram видят open_page, веб с областью help — нет»), и тест «токен Telegram и область help — «Неизвестный инструмент», страница не открывается»:

```ts
    it('веб с областью help — «Неизвестный инструмент»; Telegram, и с help тоже, — страница открывается', async () => {
      const spy = jest.spyOn(openPageModule, 'openPage').mockResolvedValue(PAGE_OK);
      const { ctrl } = make();
      const b: any = await ctrl.callTool(bearer('web', { scope: 'help' }), { url: 'https://example.com/' }, 'open_page');
      expect(b).toEqual({ ok: false, error: 'Неизвестный инструмент: open_page' });
      expect(spy).not.toHaveBeenCalled();
      await ctrl.callTool(bearer('telegram'), { url: 'https://example.com/' }, 'open_page');
      await ctrl.callTool(bearer('telegram', { scope: 'help' }), { url: 'https://example.com/' }, 'open_page');
      expect(spy).toHaveBeenCalledTimes(2);
    });
```

- [ ] **Step 6: Зелёный прогон всех спеков продуктов, коммит**

```bash
git add src/chat/products-relay-fields.ts src/mcp/products-mcp.controller.ts src/mcp/products-mcp.controller.spec.ts src/mcp/products-mcp.note-file.spec.ts src/mcp/products-mcp.open-page.spec.ts
git commit -q -m "feat(products): токен канала telegram для релея, набор Telegram как у веба

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(src/mcp/products-mcp|src/mcp/relay-products|products-relay-fields)'
```

Expected: PASS всех файлов, включая три правленых.

---

### Task 7: Разбор потока релея и разбор строки ссылки

Спека, раздел 1 «Чему доучить общий клиент». Чистый сборщик событий потока — по образцу разбора в `agentReply` и `uploadAndChat`; плюс `notice` (служебная реплика платформы, её показывает и ход с вложениями) и имена шагов работы для статуса в Telegram.

**Files:**
- Create: `src/chat/relay-stream-collector.ts`
- Modify: `src/chat/chat-files/relay-links.ts` (после `outputFileLines`)
- Test: `src/chat/relay-stream-collector.spec.ts`, `src/chat/chat-files/relay-links.parse.spec.ts`

- [ ] **Step 1: Тесты**

`src/chat/relay-stream-collector.spec.ts`:

```ts
import { RelayStreamCollector } from './relay-stream-collector';

const line = (ev: any) => `data: ${JSON.stringify(ev)}\n`;

describe('RelayStreamCollector', () => {
  it('текст, шаг работы, файлы и расход; строка может прийти кусками', () => {
    const tools: string[] = [];
    const c = new RelayStreamCollector((t) => tools.push(t));
    const all =
      line({ type: 'delta', text: 'Собираю таблицу.' }) +
      line({ type: 'tool', tool: 'Bash', input: 'python make.py' }) +
      line({ type: 'delta', text: 'Готово.' }) +
      line({
        type: 'done', costUsd: 0.5, turnCostUsd: 0.1,
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0 },
        outputFiles: [{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }, { name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }],
      });
    c.feed(all.slice(0, 17));
    c.feed(all.slice(17));
    c.end();
    expect(tools).toEqual(['Bash']);
    expect(c.text()).toContain('Собираю таблицу.');
    expect(c.text()).toContain('Готово.');
    expect(c.gotDone).toBe(true);
    expect(c.failed).toBe(false);
    expect(c.costUsd).toBe(0.5);
    expect(c.usage.input).toBe(1000);
    expect(c.outputFiles).toEqual([{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }]);
    expect(c.dones).toHaveLength(1);
  });

  it('result берётся, только если текста не было; notice идёт в текст', () => {
    const a = new RelayStreamCollector();
    a.feed(line({ type: 'result', text: 'итог' }) + line({ type: 'done' }));
    a.end();
    expect(a.text()).toBe('итог');

    const b = new RelayStreamCollector();
    b.feed(line({ type: 'delta', text: 'ответ' }) + line({ type: 'result', text: 'ответ' }) + line({ type: 'notice', text: 'Ответила запасная модель.' }));
    b.end();
    expect(b.text()).not.toMatch(/ответответ/);
    expect(b.text()).toContain('Ответила запасная модель.');
  });

  it('done с failed и запасной моделью', () => {
    const c = new RelayStreamCollector();
    c.feed(line({ type: 'done', failed: true, provider: 'kimi', fallback: true }));
    c.end();
    expect(c.failed).toBe(true);
    expect(c.failReason).toBe('unknown');
    expect(c.fallback).toBe(true);
  });

  it('хвост без перевода строки дочитывается в end(); мусорные строки пропускаются', () => {
    const c = new RelayStreamCollector();
    c.feed('data: {битый json}\n: ping\n');
    c.feed(`data: ${JSON.stringify({ type: 'delta', text: 'хвост' })}`);
    c.end();
    expect(c.text()).toBe('хвост');
  });

  it('сбой колбэка шага работы не роняет разбор', () => {
    const c = new RelayStreamCollector(() => { throw new Error('статус не обновился'); });
    c.feed(line({ type: 'tool', tool: 'Write' }) + line({ type: 'delta', text: 'ок' }));
    c.end();
    expect(c.text()).toContain('ок');
  });
});
```

`src/chat/chat-files/relay-links.parse.spec.ts`:

```ts
import { outputFileLines, parseLinkLine } from './relay-links';

describe('parseLinkLine', () => {
  it('разбирает собственную строку бэка', () => {
    const [l] = outputFileLines([{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }], 'https://r.linkeon.io');
    expect(parseLinkLine(l)).toEqual({ name: 'plan.xlsx', url: 'https://r.linkeon.io/files/abc/plan.xlsx' });
  });

  it('чужая строка — null', () => {
    expect(parseLinkLine('Скачать тут: https://x')).toBeNull();
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/chat/relay-stream-collector.spec.ts src/chat/chat-files/relay-links.parse.spec.ts
git commit -q -m "test(chat): разбор потока релея для внешнего канала (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(relay-stream-collector|relay-links\.parse)'
```

Expected: FAIL — модулей нет.

- [ ] **Step 3: `parseLinkLine`**

`src/chat/chat-files/relay-links.ts`, после `outputFileLines`:

```ts
/** Имя и адрес из собственной строки бэка `[Скачать имя](адрес)`; другая строка — null. */
export function parseLinkLine(line: string): { name: string; url: string } | null {
  const m = line.match(LINK_LINE_RE);
  return m ? { name: m[1], url: m[2] } : null;
}
```

- [ ] **Step 4: Сборщик**

`src/chat/relay-stream-collector.ts`:

```ts
import { BlockJoiner } from './block-separator';
import { RelayOutputFile, collectOutputFiles } from './chat-files/relay-links';
import { readDoneProvider } from './answer-provider';
import type { SdkUsageTotals } from './chat.service';

/**
 * Разбор потока релея (строки `data: {json}`) для хода внешнего канала —
 * ChatService.runChannelTurn (спека 2026-12-25-tg-bot-via-relay, раздел 1).
 * Те же правила, что в agentReply и в ходе с вложениями (uploadAndChat):
 * разделитель после шага работы (block-separator.ts), `result` — только если
 * текста ещё не было, расход и файлы хода — из `done`. В отличие от agentReply
 * здесь есть `notice` — служебная реплика платформы для человека (её показывает
 * и ход с вложениями) — и имя шага работы для статуса в чате.
 *
 * Сырые события `done` копятся в `dones`: стоимость хода считает RelayTurnCost
 * из chat.service.ts — импортировать его сюда значило бы замкнуть модули.
 */
export class RelayStreamCollector {
  readonly usage: SdkUsageTotals = {
    input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0,
  };
  costUsd = 0;
  failed = false;
  failReason: string | undefined;
  gotDone = false;
  /** Ход отвечала запасная модель (done.fallback) — к списанию потолок аварийного хода. */
  fallback = false;
  readonly outputFiles: RelayOutputFile[] = [];
  readonly dones: any[] = [];
  private readonly chunks: string[] = [];
  private readonly joiner = new BlockJoiner(() => this.chunks.join(''));
  private buffer = '';

  constructor(private readonly onTool?: (tool: string) => void) {}

  /** Кусок потока: последняя строка может быть неполной — ждёт следующего куска. */
  feed(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
    for (const l of lines) this.line(l);
  }

  /** Конец потока: дочитать хвост без перевода строки. */
  end(): void {
    if (this.buffer) {
      this.line(this.buffer);
      this.buffer = '';
    }
  }

  text(): string {
    return this.chunks.join('');
  }

  private line(raw: string): void {
    if (!raw.startsWith('data: ')) return;
    let ev: any;
    try {
      ev = JSON.parse(raw.slice(6));
    } catch {
      return;
    }
    if (ev.type === 'delta' || ev.type === 'text') {
      if (typeof ev.text === 'string') this.chunks.push(this.joiner.text(ev.text));
    } else if (ev.type === 'notice') {
      if (typeof ev.text === 'string' && ev.text) this.chunks.push(this.joiner.text(ev.text));
    } else if (ev.type === 'tool') {
      this.joiner.tool();
      if (this.onTool && typeof ev.tool === 'string') {
        // Статус в чате — вторичен: его сбой не должен стоить ответа.
        try { this.onTool(ev.tool); } catch { /* ignore */ }
      }
    } else if (ev.type === 'result') {
      if (typeof ev.text === 'string' && ev.text && this.chunks.length === 0) this.chunks.push(ev.text);
    } else if (ev.type === 'done') {
      this.done(ev);
    }
  }

  private done(ev: any): void {
    this.gotDone = true;
    this.dones.push(ev);
    if (ev.failed === true) {
      this.failed = true;
      this.failReason = typeof ev.failReason === 'string' && ev.failReason.length > 0 ? ev.failReason : 'unknown';
    }
    if (typeof ev.costUsd === 'number' && ev.costUsd > 0) this.costUsd += ev.costUsd;
    if (ev.usage && typeof ev.usage === 'object') {
      for (const k of Object.keys(this.usage) as (keyof SdkUsageTotals)[]) {
        const v = ev.usage[k];
        if (typeof v === 'number' && v > 0) this.usage[k] += v;
      }
    }
    if (readDoneProvider(ev).fallback) this.fallback = true;
    collectOutputFiles(this.outputFiles, ev.outputFiles);
  }
}
```

- [ ] **Step 5: Зелёный прогон и коммит**

```bash
git add src/chat/relay-stream-collector.ts src/chat/chat-files/relay-links.ts
git commit -q -m "feat(chat): RelayStreamCollector и parseLinkLine

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(relay-stream-collector|relay-links)'
```

Expected: PASS. Если тест про `result` после `delta` упал из-за того, что `BlockJoiner.text` добавляет разделитель, — это не баг сборщика: ожидание «нет `ответответ`» остаётся верным; не подгонять тест.

---

### Task 8: `ChatService.runChannelTurn` и `waitConversationIdle`

Спека, разделы 1, 1а «Один ход за раз», 4. Ход релея внешнего канала: промпт целиком от вызывающего, вложения, файлы на выходе с копией в хранилище, стоимость хода по формуле веба (`computeSdkCharge` от `turnCostUsd`, не `done.costUsd`), учёт идущих ходов. Списания внутри нет — его делает вызывающий (у бота платит владелец через `TgBillingService`). Метод живёт в `ChatService`: ему нужны закрытые `openTurn`, `computeSdkCharge`, `stripToolTags`.

**Files:**
- Modify: `src/chat/chat.service.ts` (импорты; интерфейсы рядом с `AgentReplyOpts`; методы после `generateAgentReplyWithCharge`)
- Test: `src/chat/chat.service.channel-turn.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { Readable } from 'stream';
import axios from 'axios';
import { ChatService, RelaySessionBusyError } from './chat.service';
import { RelayDrainingError } from './relay-drain-retry';
import { SEAT_TOKENS_PER_USD } from '../common/billing-rates';

jest.mock('axios');
jest.mock('../common/telegram-alert', () => ({
  sendTelegramAlert: jest.fn(async () => {}),
  sendTelegramPayload: jest.fn(async () => {}),
}));
const mockForms: Array<{ parts: Array<[string, any, any]> }> = [];
jest.mock('form-data', () => jest.fn().mockImplementation(() => {
  const f: any = { parts: [] as any[] };
  f.append = (k: string, v: any, o?: any) => { f.parts.push([k, v, o]); };
  f.getHeaders = () => ({});
  mockForms.push(f);
  return f;
}));

function sseStream(events: any[]): Readable {
  const s = new Readable({ read() {} });
  process.nextTick(() => {
    for (const ev of events) s.push(`data: ${JSON.stringify(ev)}\n`);
    s.push(null);
  });
  return s;
}

function makeService() {
  const pg = { query: jest.fn(async () => ({ rows: [] })) };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  return new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined,
  );
}

const USAGE = { input: 1000, output: 100, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0 };
const LINKEON = { linkeon_token: 'tok', linkeon_mcp_url: 'https://my.linkeon.io/webhook/mcp/linkeon', fs_key: 'a'.repeat(32) };
const base = {
  userId: 'u1', relaySid: 'tg_7_12_ru', systemPrompt: 'Персона', history: 'USER: привет', message: 'сделай таблицу',
  linkeon: LINKEON, billingContext: 'tg', alertAssistantId: '12',
};

afterEach(() => { jest.clearAllMocks(); mockForms.length = 0; });

describe('runChannelTurn', () => {
  it('форма: файлы, промпт, история, продукты, инструменты, Taler ID', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'delta', text: 'Готово' }, { type: 'done', usage: USAGE, turnCostUsd: 0.1 }]) });
    const svc = makeService();
    await svc.runChannelTurn({
      ...base,
      files: [{ name: 'brief.pdf', buffer: Buffer.from('%PDF'), contentType: 'application/pdf' }],
      products: { products_token: 'p', products_mcp_url: 'https://my.linkeon.io/webhook/mcp/products' },
      talerid: { token: 't', mcpUrl: 'https://api.talerid.io/mcp' },
    });
    const parts = mockForms[0].parts;
    const field = (k: string) => parts.filter(([n]) => n === k).map(([, v]) => v);
    expect(parts[0][0]).toBe('files');
    expect(parts[0][2]).toEqual({ filename: 'brief.pdf', contentType: 'application/pdf' });
    expect(field('message')).toEqual(['сделай таблицу']);
    expect(field('sessionId')).toEqual(['tg_7_12_ru']);
    expect(field('systemPrompt')).toEqual(['Персона']);
    expect(field('history')).toEqual(['USER: привет']);
    expect(field('products_token')).toEqual(['p']);
    expect(field('linkeon_token')).toEqual(['tok']);
    expect(field('fs_key')).toEqual(['a'.repeat(32)]);
    expect(field('talerid_token')).toEqual(['t']);
  });

  it('текст, файлы хода адресом релея (хранилища нет), стоимость хода, не сессии', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'delta', text: 'Таблица готова.' },
      { type: 'done', usage: USAGE, costUsd: 6.21, turnCostUsd: 0.1, outputFiles: [{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }] },
    ]) });
    const r = await makeService().runChannelTurn(base);
    expect(r.failed).toBe(false);
    expect(r.text).toBe('Таблица готова.');
    expect(r.files).toEqual([{ name: 'plan.xlsx', url: 'https://r.linkeon.io/files/abc/plan.xlsx' }]);
    expect(r.tokens).toBe(Math.ceil(0.1 * SEAT_TOKENS_PER_USD));
  });

  it('общий разговор: ход виден кабинету, пока идёт, и снимается после', async () => {
    let seenDuring = false;
    const svc = makeService();
    (axios.post as jest.Mock).mockImplementation(async () => {
      seenDuring = svc.getActiveTurn('u1', '12').active;
      return { data: sseStream([{ type: 'delta', text: 'ок' }, { type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) };
    });
    await svc.runChannelTurn({ ...base, conversationAssistantId: '12' });
    expect(seenDuring).toBe(true);
    expect(svc.getActiveTurn('u1', '12').active).toBe(false);
  });

  it('группа (без общего разговора) кабинет не трогает', async () => {
    const svc = makeService();
    let seen = true;
    (axios.post as jest.Mock).mockImplementation(async () => {
      seen = svc.getActiveTurn('u1', '12').active;
      return { data: sseStream([{ type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) };
    });
    await svc.runChannelTurn(base);
    expect(seen).toBe(false);
  });

  it('сессия уже занята запросом к релею — RelaySessionBusyError, релей не зовётся', async () => {
    const svc = makeService();
    svc.beginRelayRun('tg_7_12_ru');
    await expect(svc.runChannelTurn(base)).rejects.toBeInstanceOf(RelaySessionBusyError);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('шлагбаум выката до конца бюджета — failed без текста и без списания', async () => {
    const svc = makeService();
    jest.spyOn(svc, 'postRelayTurn').mockRejectedValue(new RelayDrainingError(false, 3));
    const r = await svc.runChannelTurn(base);
    expect(r.failed).toBe(true);
    expect(r.failReason).toBe('relay_draining');
    expect(r.text).toBe('');
    expect(r.tokens).toBe(0);
  });

  it('поток без done — failed: ответ мог оборваться', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'delta', text: 'обрыв' }]) });
    const r = await makeService().runChannelTurn(base);
    expect(r.failed).toBe(true);
    expect(r.tokens).toBe(0);
  });
});

describe('waitConversationIdle', () => {
  it('разговор свободен — сразу true, без ожидания', async () => {
    const sleep = jest.fn(async () => {});
    expect(await makeService().waitConversationIdle('s', 'u1', '12', 60_000, sleep)).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('ждёт, пока кабинет закончит ход', async () => {
    const svc = makeService();
    const mark = svc.beginUploadTurn('u1', '12');
    const sleep = jest.fn(async () => { svc.endUploadTurn('u1', '12', mark); });
    expect(await svc.waitConversationIdle('s', 'u1', '12', 60_000, sleep)).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('не дождался — false', async () => {
    const svc = makeService();
    svc.beginRelayRun('s');
    expect(await svc.waitConversationIdle('s', 'u1', '12', 0, async () => {})).toBe(false);
  });
});
```

`RelayDrainingError(superseded, attempts, lastRefusal?)` — `src/chat/relay-drain-retry.ts:44`.

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/chat/chat.service.channel-turn.spec.ts
git commit -q -m "test(chat): ход релея внешнего канала (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/chat/chat.service.channel-turn'
```

Expected: FAIL — `svc.runChannelTurn is not a function`.

- [ ] **Step 3: Импорты**

В `src/chat/chat.service.ts`:

```ts
import { RelayOutputFile, collectOutputFiles, outputFileLines, parseLinkLine, storeRelayLinks } from './chat-files/relay-links';
import { RelayStreamCollector } from './relay-stream-collector';
```

(первая строка заменяет существующий импорт из `./chat-files/relay-links`, стр. 50.)

- [ ] **Step 4: Интерфейсы**

Сразу после `export interface ChargedAgentReply ... { ... }`:

```ts
/** Файл, который внешний канал отдаёт в ход релея (multipart-поле `files`). */
export interface ChannelTurnFile {
  name: string;
  buffer: Buffer;
  contentType: string;
}

/**
 * Ход релея для внешнего канала (Telegram) — ChatService.runChannelTurn.
 * Спека 2026-12-25-tg-bot-via-relay-design.md, разделы 1 и 1а.
 */
export interface ChannelTurnParams {
  /** Кто платит и от чьего имени инструменты — владелец бота. */
  userId: string;
  /** Ключ сессии релея, уже готовый: личка — из buildUploadHandoff, группа — свой. */
  relaySid: string;
  /**
   * Общий с вебом разговор (личка): ход встаёт в учёт кабинета этой пары
   * (activeTurns) — открытая вкладка показывает «ассистент работает» и
   * придерживает новое сообщение, а не обрывает ход.
   */
  conversationAssistantId?: string;
  systemPrompt: string;
  /** Хвост переписки — релей вставит его только при холодном старте сессии. */
  history?: string;
  message: string;
  files?: ChannelTurnFile[];
  products?: { products_token: string; products_mcp_url: string };
  linkeon: LinkeonRelayFields;
  talerid?: { token: string; mcpUrl: string } | null;
  /** Шаг работы (имя инструмента) — для статуса в чате. */
  onTool?: (tool: string) => void;
  /** Метка строки billing[…] в журнале. */
  billingContext: string;
  /** Ассистент — для алерта страховки списания. */
  alertAssistantId: string;
}

export interface ChannelTurnResult {
  text: string;
  failed: boolean;
  failReason?: string;
  /** Стоимость хода в токенах — та же формула, что у веб-хода. 0 у упавшего хода. */
  tokens: number;
  usd: number;
  /** Файлы хода: адрес — копия в нашем хранилище, а если копия не вышла — релей. */
  files: Array<{ name: string; url: string }>;
  durationMs: number;
}
```

- [ ] **Step 5: Методы**

Сразу после `generateAgentReplyWithCharge`:

```ts
  /**
   * Ход релея для внешнего канала — Telegram-бот (спека
   * 2026-12-25-tg-bot-via-relay-design.md). Промпт целиком от вызывающего:
   * у бота свои ассистенты пользователя и свой промпт группы, а личка берёт
   * персону, ключ сессии и хвост из buildUploadHandoff — тот же разговор, что
   * и веб. Остальное — как у хода с вложениями (uploadAndChat): учёт идущих
   * ходов, шлагбаум выката, копия файлов хода в хранилище, стоимость хода по
   * computeSdkCharge от turnCostUsd (не done.costUsd — у возобновлённой сессии
   * это стоимость всей сессии, инцидент 14.10.2026).
   *
   * Списания здесь нет: у бота платит владелец через TgBillingService, и
   * токены считает вызывающий из `tokens`. Упавший ход (failed) — tokens 0.
   *
   * Сессия занята запросом к релею — RelaySessionBusyError без вызова релея:
   * иначе релей пре-эмптил бы идущий ход (activeChildren).
   */
  async runChannelTurn(p: ChannelTurnParams): Promise<ChannelTurnResult> {
    const startedAt = Date.now();
    if (this.relayRunning.has(p.relaySid)) throw new RelaySessionBusyError(p.relaySid);
    const AGENT_URL = process.env.AGENT_URL || 'https://r.linkeon.io';
    // Модель — личный выбор владельца или общий рубильник, как у веб-хода.
    const route = await resolveAnswerProvider(false, p.userId, this.llmProvider);
    const FormData = require('form-data');
    // Форма multipart — поток: на каждый повтор под шлагбаумом — новая.
    const buildForm = () => {
      const fd = new FormData();
      for (const f of p.files ?? []) fd.append('files', f.buffer, { filename: f.name, contentType: f.contentType });
      fd.append('message', p.message);
      fd.append('sessionId', p.relaySid);
      // Без поля релей подставил бы свой «universal agent» вместо персоны.
      if (p.systemPrompt) fd.append('systemPrompt', p.systemPrompt);
      if (p.history) fd.append('history', p.history);
      if (p.products) {
        fd.append('products_token', p.products.products_token);
        fd.append('products_mcp_url', p.products.products_mcp_url);
      }
      appendLinkeonFields(fd, p.linkeon);
      if (p.talerid) {
        fd.append('talerid_token', p.talerid.token);
        fd.append('talerid_mcp_url', p.talerid.mcpUrl);
      }
      for (const [k, v] of Object.entries(relayProviderFields(false, route.provider))) fd.append(k, v);
      return fd;
    };

    const turnKey = p.conversationAssistantId ? `${p.userId}_${p.conversationAssistantId}` : null;
    const turnMark = turnKey ? this.openTurn(turnKey) : 0;
    const relayMark = this.beginRelayRun(p.relaySid);
    this.beginStream();
    const collector = new RelayStreamCollector(p.onTool);
    let drainFailure: string | null = null;
    try {
      try {
        const resp: any = await this.postRelayTurn(p.relaySid, relayMark, null, () => {
          const fd = buildForm();
          return axios.post(`${AGENT_URL}/chat`, fd, {
            headers: { ...fd.getHeaders(), ...relayAuthHeaders() },
            responseType: 'stream',
            timeout: 600000,
            maxRedirects: 0,
          });
        });
        await new Promise<void>((resolve, reject) => {
          resp.data.on('data', (chunk: Buffer) => collector.feed(chunk.toString()));
          resp.data.on('end', () => { collector.end(); resolve(); });
          resp.data.on('error', reject);
        });
      } catch (e) {
        if (!(e instanceof RelayDrainingError)) throw e;
        // Шлагбаум выката — штатный исход: ход не состоялся, списывать нечего.
        logRelayDrainOutcome(this.logger, e);
        drainFailure = e.superseded ? 'relay_superseded' : 'relay_draining';
      } finally {
        // Процесс релея закончился — метку снимаем ДО копирования файлов
        // (см. комментарий у объявления relayRunning).
        this.endRelayRun(p.relaySid, relayMark);
      }

      const text = drainFailure ? '' : stripProductActionBlocks(this.stripToolTags(collector.text())).trim();
      let files: Array<{ name: string; url: string }> = [];
      if (!drainFailure && collector.outputFiles.length > 0) {
        // Копия к нам: на релее файлы живут во временном /tmp. storeRelayLinks
        // не бросает и без хранилища возвращает строки как были — с адресом релея.
        const stored = await this.storeRelayLinks(outputFileLines(collector.outputFiles, AGENT_URL), AGENT_URL, { userId: p.userId });
        files = stored.map(parseLinkLine).filter((x): x is { name: string; url: string } => x !== null);
      }

      const failed = !!drainFailure || collector.failed || !collector.gotDone;
      const failReason = drainFailure
        ?? (collector.failed ? collector.failReason : !collector.gotDone ? 'no_done' : undefined);
      const turnCost = new RelayTurnCost();
      for (const ev of collector.dones) turnCost.add(ev);
      const charge = capFallbackCharge(
        this.computeSdkCharge(collector.usage, collector.costUsd, text, turnCost.usd),
        collector.fallback ? await this.fallbackTurnCap(p.userId) : null,
      );
      if (!failed) {
        const logLine = `billing[${p.billingContext}:${charge.source}]: tokens=${charge.tokens} ${charge.note}`;
        if (charge.source === 'length') this.logger.warn(logLine);
        else this.logger.log(logLine);
        this.alertTurnCostFloor(p.userId, p.alertAssistantId, charge, charge.tokens);
      }
      return {
        text,
        failed,
        failReason,
        tokens: failed ? 0 : charge.tokens,
        usd: failed ? 0 : charge.usd,
        files,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      this.endStream();
      if (turnKey) this.closeTurn(turnKey, turnMark);
    }
  }

  /**
   * Ждёт, пока в разговоре нет идущего хода: ни запроса к релею по этой сессии
   * (relayRunning), ни хода кабинета этой пары (activeTurns). Для лички
   * Telegram — общего с вебом разговора (спека 2026-12-25-tg-bot-via-relay,
   * 1а): иначе её ход пре-эмптил бы ответ, который сейчас пишется в вебе.
   * true — дождались, false — вышло время.
   *
   * Между «свободно» и меткой runChannelTurn остаётся один tick без await —
   * если туда успеет веб-ход, runChannelTurn честно бросит RelaySessionBusyError.
   */
  async waitConversationIdle(
    relaySid: string,
    userId: string,
    assistantId: string,
    timeoutMs: number,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ): Promise<boolean> {
    const key = `${userId}_${assistantId}`;
    const deadline = Date.now() + timeoutMs;
    while (this.relayRunning.has(relaySid) || this.activeTurns.has(key)) {
      if (Date.now() >= deadline) return false;
      await sleep(2000);
    }
    return true;
  }
```

- [ ] **Step 6: Зелёный прогон, соседи, коммит, tsc**

```bash
git add src/chat/chat.service.ts
git commit -q -m "feat(chat): runChannelTurn и waitConversationIdle — ход релея для Telegram

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(chat\.service\.channel-turn|chat\.fallback-turn-cap|chat\.service\.agent-reply|chat\.service\.linkeon-fields)'
```

Expected: PASS. Дельта tsc — пусто (`SdkCharge` — `tokens`, `usd`, `source`, `note`, стр. 150 `chat.service.ts`).

---

### Task 9: Переключатель `tg_bot_settings.relay_mode`

Спека, раздел 6.

**Files:**
- Create: `src/tg-bot/migrations/005_tg_bot_settings.sql`
- Create: `src/tg-bot/tg-relay-settings.ts`
- Test: `src/tg-bot/tg-relay-settings.spec.ts`, `src/tg-bot/tg-relay-settings.pg.spec.ts`

- [ ] **Step 1: Тесты**

`src/tg-bot/tg-relay-settings.spec.ts`:

```ts
import { TgRelaySettings, relayRouteFor } from './tg-relay-settings';

describe('путь хода по режиму', () => {
  it.each([
    ['off', true, 'legacy'], ['off', false, 'legacy'],
    ['owner', true, 'relay'], ['owner', false, 'legacy'],
    ['on', true, 'relay'], ['on', false, 'relay'],
  ] as const)('%s, личное=%s → %s', (mode, personal, route) => {
    expect(relayRouteFor(mode, personal)).toBe(route);
  });
});

describe('TgRelaySettings', () => {
  afterEach(() => jest.restoreAllMocks());

  it('нет строки или незнакомое значение — off', async () => {
    const pg = { query: jest.fn().mockResolvedValueOnce({ rows: [] }) };
    expect(await new TgRelaySettings(pg as any).mode()).toBe('off');
    const pg2 = { query: jest.fn().mockResolvedValueOnce({ rows: [{ value: 'всё' }] }) };
    expect(await new TgRelaySettings(pg2 as any).mode()).toBe('off');
  });

  it('сбой базы (таблицы ещё нет) — off, старый путь', async () => {
    const pg = { query: jest.fn().mockRejectedValue(new Error('relation "tg_bot_settings" does not exist')) };
    expect(await new TgRelaySettings(pg as any).mode()).toBe('off');
  });

  it('кэш 30 секунд', async () => {
    const pg = { query: jest.fn().mockResolvedValue({ rows: [{ value: 'on' }] }) };
    const s = new TgRelaySettings(pg as any);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await s.mode()).toBe('on');
    now.mockReturnValue(1_000_000 + 29_000);
    await s.mode();
    expect(pg.query).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 31_000);
    await s.mode();
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('claim — первый получает true, второй false', async () => {
    const pg = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ key: 'k' }] })
      .mockResolvedValueOnce({ rows: [] }) };
    const s = new TgRelaySettings(pg as any);
    expect(await s.claim('k', { state: 'migrating' })).toBe(true);
    expect(await s.claim('k', { state: 'migrating' })).toBe(false);
    expect(String(pg.query.mock.calls[0][0])).toMatch(/ON CONFLICT \(key\) DO NOTHING RETURNING key/);
  });
});
```

`src/tg-bot/tg-relay-settings.pg.spec.ts`:

```ts
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { TgRelaySettings } from './tg-relay-settings';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;

maybe('tg_bot_settings против живого Postgres', () => {
  let pool: Pool;
  let s: TgRelaySettings;
  const SCHEMA = 'tgrelay_settings';
  beforeAll(async () => {
    const admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await admin.end();
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', '005_tg_bot_settings.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql); // повторный старт API
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE tg_bot_settings');
    s = new TgRelaySettings({ query: (q: string, p?: any[]) => pool.query(q, p) } as any);
  });
  afterAll(async () => { await pool.end(); });

  it('режим из jsonb-строки, как его ставит инструкция в CLAUDE.md', async () => {
    await pool.query(`INSERT INTO tg_bot_settings (key, value) VALUES ('relay_mode', '"owner"')`);
    expect(await s.mode()).toBe('owner');
  });

  it('setJson / getJson / claim', async () => {
    expect(await s.claim('private_legacy:1', { state: 'migrating' })).toBe(true);
    expect(await s.claim('private_legacy:1', { state: 'migrating' })).toBe(false);
    await s.setJson('private_legacy:1', { briefPending: true });
    expect(await s.getJson('private_legacy:1')).toEqual({ briefPending: true });
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-relay-settings.spec.ts src/tg-bot/tg-relay-settings.pg.spec.ts
git commit -q -m "test(tg-bot): переключатель хода через релей (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-relay-settings'
```

Expected: FAIL — нет модуля.

- [ ] **Step 3: Миграция**

`src/tg-bot/migrations/005_tg_bot_settings.sql`:

```sql
-- Переключатель хода Telegram-бота через релей и разовые отметки переноса
-- лички (спека docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md,
-- раздел 6). Новая маленькая таблица — CREATE IF NOT EXISTS дёшев на каждом
-- старте API.
--
-- relay_mode — jsonb-строка: '"off"' | '"owner"' | '"on"'. Нет строки — off.
-- private_legacy:<configId> — отметка переноса переписки лички в ленту веба.
CREATE TABLE IF NOT EXISTS tg_bot_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

- [ ] **Step 4: Сервис настроек**

`src/tg-bot/tg-relay-settings.ts`:

```ts
import { Injectable, Logger } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';

/** Режим хода Telegram через релей (спека 2026-12-25-tg-bot-via-relay, раздел 6). */
export type TgRelayMode = 'off' | 'owner' | 'on';
export const TG_RELAY_MODES: readonly TgRelayMode[] = ['off', 'owner', 'on'];

/**
 * Путь хода. owner — через релей только ходы с личными инструментами
 * (владелец в личке и в своей группе без посторонних); остальное — по-старому.
 */
export function relayRouteFor(mode: TgRelayMode, personal: boolean): 'relay' | 'legacy' {
  if (mode === 'on') return 'relay';
  if (mode === 'owner' && personal) return 'relay';
  return 'legacy';
}

const MODE_CACHE_MS = 30_000;

/**
 * tg_bot_settings: переключатель и разовые отметки. Откат — UPDATE без
 * выката; кэш 30 секунд, чтобы не читать базу на каждое сообщение группы.
 * Сбой чтения режима — off: старый путь работает всегда.
 */
@Injectable()
export class TgRelaySettings {
  private readonly logger = new Logger(TgRelaySettings.name);
  private cached: { mode: TgRelayMode; at: number } | null = null;

  constructor(private readonly pg: PgService) {}

  async mode(): Promise<TgRelayMode> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < MODE_CACHE_MS) return this.cached.mode;
    let mode: TgRelayMode = 'off';
    try {
      const r = await this.pg.query(`SELECT value FROM tg_bot_settings WHERE key = 'relay_mode'`);
      const v = r.rows[0]?.value;
      if (typeof v === 'string' && (TG_RELAY_MODES as readonly string[]).includes(v)) mode = v as TgRelayMode;
    } catch (e: any) {
      this.logger.warn(`relay_mode не прочитан — старый путь: ${e?.message}`);
    }
    this.cached = { mode, at: now };
    return mode;
  }

  async getJson<T = any>(key: string): Promise<T | null> {
    const r = await this.pg.query(`SELECT value FROM tg_bot_settings WHERE key = $1`, [key]);
    return (r.rows[0]?.value ?? null) as T | null;
  }

  async setJson(key: string, value: unknown): Promise<void> {
    await this.pg.query(
      `INSERT INTO tg_bot_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  /** Атомарно занять ключ: true — занял этот вызов, false — ключ уже был. */
  async claim(key: string, value: unknown): Promise<boolean> {
    const r = await this.pg.query(
      `INSERT INTO tg_bot_settings (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO NOTHING RETURNING key`,
      [key, JSON.stringify(value)],
    );
    return r.rows.length > 0;
  }
}
```

- [ ] **Step 5: Зелёный прогон и коммит**

```bash
git add src/tg-bot/migrations/005_tg_bot_settings.sql src/tg-bot/tg-relay-settings.ts
git commit -q -m "feat(tg-bot): tg_bot_settings и переключатель relay_mode

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-relay-settings'
```

Expected: PASS (`.pg.spec` — не skipped).

---

### Task 10: Ответ релея → текст для Telegram, картинки, видео

Спека, раздел 2. Чистые функции.

**Files:**
- Create: `src/tg-bot/tg-relay-reply.ts`
- Test: `src/tg-bot/tg-relay-reply.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { markdownToTelegramText, relayHistoryText, splitRelayReply } from './tg-relay-reply';

describe('markdownToTelegramText', () => {
  it('заголовки, жирный, курсив, код, списки', () => {
    const md = '## План\n**Итог:** *готово*\n- первое\n* второе\n`npm ci`';
    expect(markdownToTelegramText(md)).toBe('План\nИтог: готово\n• первое\n• второе\nnpm ci');
  });

  it('таблица — строками, разделитель выкинут', () => {
    const md = '| Месяц | Сумма |\n|---|---:|\n| Январь | 100 |';
    expect(markdownToTelegramText(md)).toBe('Месяц — Сумма\nЯнварь — 100');
  });

  it('ссылки — «текст: адрес», голый адрес не дублируется', () => {
    expect(markdownToTelegramText('[Кабинет](https://my.linkeon.io/profile)')).toBe('Кабинет: https://my.linkeon.io/profile');
    expect(markdownToTelegramText('[https://x.io](https://x.io)')).toBe('https://x.io');
  });

  it('код в ограждении — как есть, без значков ограждения', () => {
    expect(markdownToTelegramText('```\n**не трогать**\n```')).toBe('**не трогать**');
  });

  it('подчёркивания в именах файлов не трогает, лишние пустые строки схлопывает', () => {
    expect(markdownToTelegramText('файл my_plan_v2.xlsx\n\n\n\nконец')).toBe('файл my_plan_v2.xlsx\n\nконец');
  });
});

describe('splitRelayReply', () => {
  it('картинки, видео и метки веба уходят из текста', () => {
    const raw =
      'Вот обложка:\n![](https://s3.linkeon.io/img/a.png)\n' +
      '[VIDEO_JOB:0b8c3f2e-1111-4222-8333-944445555666]\n' +
      '[CALENDAR_PROPOSAL:abc]\n**Готово.**';
    const p = splitRelayReply(raw);
    expect(p.images).toEqual(['https://s3.linkeon.io/img/a.png']);
    expect(p.videoJobIds).toEqual(['0b8c3f2e-1111-4222-8333-944445555666']);
    expect(p.text).toBe('Вот обложка:\n\nГотово.');
  });

  it('повторы не задваиваются', () => {
    const p = splitRelayReply('![](https://a/1.png) ![x](https://a/1.png)');
    expect(p.images).toEqual(['https://a/1.png']);
  });
});

describe('relayHistoryText', () => {
  it('текст, картинки и имена файлов — чтобы бот помнил, что прислал', () => {
    const p = splitRelayReply('Готово ![](https://a/1.png)');
    expect(relayHistoryText(p, [{ name: 'plan.xlsx' }])).toBe('Готово\n🖼 https://a/1.png\n📎 plan.xlsx');
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-relay-reply.spec.ts
git commit -q -m "test(tg-bot): ответ релея в текст Telegram (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-relay-reply'
```

Expected: FAIL — нет модуля.

- [ ] **Step 3: Реализация**

`src/tg-bot/tg-relay-reply.ts`:

```ts
/**
 * Ответ ассистента релея → то, что уходит в Telegram (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 2). Промпт релея написан под
 * веб: разметка, картинки `![](адрес)`, метки `[VIDEO_JOB:…]`. Бот шлёт
 * простой текст, картинки — фото, видео — через свою очередь доставки.
 */

const IMAGE_RE = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
const VIDEO_JOB_RE = /\[VIDEO_JOB:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi;
/** Метки, которые веб рисует карточками; их инструменты в Telegram на этапе 1 выключены. */
const WEB_MARKER_RE = /\[CALENDAR_PROPOSAL:[^\]]*\]/gi;
const TABLE_RULE_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;

export interface RelayReplyParts {
  text: string;
  images: string[];
  videoJobIds: string[];
}

export function splitRelayReply(raw: string): RelayReplyParts {
  const images: string[] = [];
  const videoJobIds: string[] = [];
  let text = raw.replace(IMAGE_RE, (_m, url: string) => {
    if (!images.includes(url)) images.push(url);
    return '';
  });
  text = text.replace(VIDEO_JOB_RE, (_m, id: string) => {
    const v = id.toLowerCase();
    if (!videoJobIds.includes(v)) videoJobIds.push(v);
    return '';
  });
  text = text.replace(WEB_MARKER_RE, '');
  return { text: markdownToTelegramText(text), images, videoJobIds };
}

/**
 * Markdown веба → простой текст. Бот шлёт без parse_mode: значки разметки
 * остались бы в сообщении как есть. Подчёркивания не трогаем — они бывают в
 * именах файлов и адресах.
 */
export function markdownToTelegramText(md: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const raw of md.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }
    if (TABLE_RULE_RE.test(raw)) continue;
    let line = raw;
    if (TABLE_ROW_RE.test(line)) {
      line = line.trim().replace(/^\|/, '').replace(/\|$/, '')
        .split('|').map((c) => c.trim()).filter(Boolean).join(' — ');
    }
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    line = line.replace(/^(\s*)[-*+]\s+/, '$1• ');
    line = line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t: string, u: string) => (t.trim() === u ? u : `${t}: ${u}`));
    line = line.replace(/\*\*([^*]+)\*\*/g, '$1');
    line = line.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1$2');
    line = line.replace(/`([^`]+)`/g, '$1');
    out.push(line.replace(/\s+$/, ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Строка истории бота (tg_bot_messages): текст, картинки и имена файлов хода. */
export function relayHistoryText(parts: RelayReplyParts, files: Array<{ name: string }>): string {
  return [parts.text, ...parts.images.map((u) => `🖼 ${u}`), ...files.map((f) => `📎 ${f.name}`)]
    .filter(Boolean)
    .join('\n');
}
```

- [ ] **Step 4: Зелёный прогон и коммит**

```bash
git add src/tg-bot/tg-relay-reply.ts
git commit -q -m "feat(tg-bot): ответ релея — простой текст, картинки, видео

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-relay-reply'
```

Expected: PASS.

---

### Task 11: Строки бота — ожидание веб-хода и сбой отправки файла

Спека, разделы 1а «Один ход за раз», 2 «Сбои не молчат». Регистр — как у соседних строк каталога: ru — «вы», de — «du», es — «tú», pt — европейский «tu», fr — «vous».

**Files:**
- Modify: `src/tg-bot/tg-i18n.ts` (каталоги `ru`, `en`, `de`, `fr`, `es`, `pt`, `zh` — рядом с `video_queued`)
- Test: существующие `src/tg-bot/tg-i18n.spec.ts`, `tg-bot.i18n-review.spec.ts` + новый `src/tg-bot/tg-i18n.relay.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { TG_LANGS, tgText } from './tg-i18n';

describe('строки хода через релей', () => {
  it.each(TG_LANGS)('%s: все три строки есть и не русские вне ru', (lang) => {
    for (const key of ['relay_waiting_web', 'relay_web_busy', 'relay_file_failed'] as const) {
      const t = tgText(lang, key, { name: 'plan.xlsx' });
      expect(t.length).toBeGreaterThan(10);
      if (lang !== 'ru') expect(t).not.toMatch(/[а-яё]/i);
    }
  });

  it('имя файла подставляется', () => {
    expect(tgText('ru', 'relay_file_failed', { name: 'plan.xlsx' })).toContain('plan.xlsx');
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-i18n.relay.spec.ts
git commit -q -m "test(tg-bot): строки хода через релей (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-i18n'
```

Expected: FAIL (tsc-ошибки ключей ts-jest не ловит — падает по `undefined`).

- [ ] **Step 3: Строки**

В каждый каталог после `video_expired` (ключи `ru` задают тип `TgTextKey`, остальные — `Catalog`):

```ts
  // ru
  relay_waiting_web: '⏳ Заканчиваю ответ в веб-чате — потом отвечу здесь.',
  relay_web_busy: '⏳ В веб-чате всё ещё идёт ответ. Напишите сюда чуть позже — сообщение сохранено.',
  relay_file_failed: '⚠️ Не получилось отправить файл «{name}». Попросите прислать его ещё раз.',
```

```ts
  // en
  relay_waiting_web: "⏳ Finishing a reply in the web chat — I'll answer here right after.",
  relay_web_busy: '⏳ A reply is still running in the web chat. Please write here a bit later — your message is saved.',
  relay_file_failed: '⚠️ Couldn\'t send the file "{name}". Ask me to send it again.',
```

```ts
  // de
  relay_waiting_web: '⏳ Ich beende gerade eine Antwort im Web-Chat – danach antworte ich hier.',
  relay_web_busy: '⏳ Im Web-Chat läuft noch eine Antwort. Schreib bitte etwas später hierher – deine Nachricht ist gespeichert.',
  relay_file_failed: '⚠️ Die Datei „{name}“ konnte nicht gesendet werden. Bitte mich, sie noch einmal zu schicken.',
```

```ts
  // fr (внутри frenchTypography({...}) — пробелы перед знаками он расставит сам)
  relay_waiting_web: '⏳ Je termine une réponse dans le chat web, puis je réponds ici.',
  relay_web_busy: '⏳ Une réponse est encore en cours dans le chat web. Écrivez ici un peu plus tard — votre message est enregistré.',
  relay_file_failed: '⚠️ Impossible d’envoyer le fichier « {name} ». Demandez-moi de le renvoyer.',
```

```ts
  // es
  relay_waiting_web: '⏳ Estoy terminando una respuesta en el chat web; después respondo aquí.',
  relay_web_busy: '⏳ Todavía hay una respuesta en curso en el chat web. Escribe aquí un poco más tarde: tu mensaje está guardado.',
  relay_file_failed: '⚠️ No se pudo enviar el archivo «{name}». Pídeme que lo envíe otra vez.',
```

```ts
  // pt (европейский)
  relay_waiting_web: '⏳ Estou a terminar uma resposta no chat web — depois respondo aqui.',
  relay_web_busy: '⏳ Ainda está a decorrer uma resposta no chat web. Escreve aqui daqui a pouco — a tua mensagem ficou guardada.',
  relay_file_failed: '⚠️ Não foi possível enviar o ficheiro «{name}». Pede-me para o enviar outra vez.',
```

```ts
  // zh
  relay_waiting_web: '⏳ 正在完成网页聊天中的回复，完成后在这里回答。',
  relay_web_busy: '⏳ 网页聊天中仍有回复正在进行。请稍后再在这里发送——你的消息已保存。',
  relay_file_failed: '⚠️ 无法发送文件「{name}」。请让我再发一次。',
```

- [ ] **Step 4: Зелёный прогон всех спеков строк бота и коммит**

```bash
git add src/tg-bot/tg-i18n.ts
git commit -q -m "feat(tg-bot): строки ожидания веб-хода и сбоя отправки файла, 7 языков

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/(tg-i18n|tg-bot\.i18n)'
```

Expected: PASS, включая прежние проверки полноты каталогов и регистра.

---

### Task 12: Блок «Linkeon» для хода через релей

Спека, раздел 1 «Промпт». Старый путь (`off`) по-прежнему честно говорит «за файлами — в веб-чат»; ход через релей — что здесь всё, кроме календаря и регулярных сообщений.

**Files:**
- Modify: `src/chat/platform-guide.ts` (`telegramPlatformGuide`, ~стр. 185-212)
- Test: `src/tg-bot/tg-router.platform.relay.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { telegramPlatformGuide } from '../chat/platform-guide';

describe('блок «Linkeon» в Telegram', () => {
  it('старый путь — как раньше: за файлами в веб-чат', () => {
    expect(telegramPlatformGuide('ru')).toMatch(/В веб-чате Linkeon у ассистентов больше инструментов/);
  });

  it('ход через релей — те же инструменты, кроме календаря и регулярных сообщений', () => {
    const g = telegramPlatformGuide('ru', { relay: true });
    expect(g).not.toMatch(/больше инструментов, чем здесь/);
    expect(g).toMatch(/те же инструменты, что в веб-чате/);
    expect(g).toMatch(/календар/i);
    expect(g).toMatch(/регулярн/i);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-router.platform.relay.spec.ts
git commit -q -m "test(tg-bot): блок Linkeon для хода через релей (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-router\.platform'
```

Expected: FAIL второго теста.

- [ ] **Step 3: Реализация**

`src/chat/platform-guide.ts`: сигнатура и строка про веб-чат в `telegramPlatformGuide`:

```ts
/**
 * Блок для Telegram-бота со штатным ассистентом (tg-bot/tg-router.service.ts).
 * Кабинет назван адресом: в группе бывают люди, которые Linkeon не видели.
 * Старый путь (локальный CLI): нет файлов на выдачу, кода, календаря, рутин и
 * звонка — в веб-чате они есть. relay — ход через релей (спека
 * 2026-12-25-tg-bot-via-relay): инструменты те же, что в вебе, кроме календаря
 * и регулярных сообщений (этап 2). Озвучка есть в обоих (голосовые ответы бота).
 * helpTool — справка есть в ходе; initiative — только в ходе владельца.
 * Ссылки — только полным адресом (linksRule('plain')): бот шлёт простой текст.
 */
export function telegramPlatformGuide(
  lang: string,
  opts: { helpTool?: string; initiative?: boolean; relay?: boolean } = {},
): string {
  const l = labelsFor(lang);
  const toolsLine = opts.relay
    ? 'Здесь у тебя те же инструменты, что в веб-чате Linkeon: документы и таблицы файлами, расчёты кодом, картинки, ' +
      'видео. Календарь и регулярные сообщения в Telegram пока недоступны — их предложи сделать в веб-чате.'
    : 'В веб-чате Linkeon у ассистентов больше инструментов, чем здесь: документы и таблицы файлами, расчёты кодом, ' +
      'календарь, регулярные сообщения и голосовой звонок. Просят то, чего в этом чате нет, — так и скажи и предложи ' +
      'сделать это в веб-чате.';
  return [
    '--- LINKEON ---',
    'Этот бот — ассистент Linkeon. У Linkeon есть веб-кабинет my.linkeon.io. Если спрашивают, что это за бот, что ещё ' +
      'умеет Linkeon или где сделать то, чего нет в этом чате, — отвечай по списку разделов кабинета ниже и называй их ' +
      'так, как они подписаны (в кавычках). Чего в списке нет, не выдумывай.',
    platformSections(lang),
    linksRule('plain'),
    toolsLine,
    `Такой же бот для своей Telegram-группы заводится в «${l.studio}» → «${l.studioBots}».`,
    ...(opts.helpTool ? [helpRule(l, opts.helpTool)] : []),
    ...(opts.initiative ? [INITIATIVE_RULE] : []),
  ].join('\n');
}
```

- [ ] **Step 4: Зелёный прогон и коммит**

```bash
git add src/chat/platform-guide.ts
git commit -q -m "feat(tg-bot): блок Linkeon для хода через релей

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode '(tg-router\.platform|platform-guide)'
```

Expected: PASS обоих файлов, прежний `tg-router.platform.spec.ts` — зелёный.

---

### Task 13: Промпт группы и данные роутера для хода через релей

Спека, раздел 1 «Промпт», «Сессия». Системный промпт группы стабилен — релей замораживает его на сессию (`prompt_snapshot`), поэтому всё, что меняется от хода к ходу (дата, профиль, новые реплики группы), — в теле хода. Ключ сессии группы включает ассистента и язык: сменили — новая сессия.

**Files:**
- Create: `src/tg-bot/tg-relay-prompt.ts`
- Modify: `src/tg-bot/tg-router.service.ts` (новые публичные методы после `resolveSystemPrompt`)
- Test: `src/tg-bot/tg-relay-prompt.spec.ts`, `src/tg-bot/tg-router.relay-data.spec.ts`

- [ ] **Step 1: Тесты**

`src/tg-bot/tg-relay-prompt.spec.ts`:

```ts
import {
  TELEGRAM_PRIVATE_NOTE, buildGroupSystemPrompt, buildGroupTurnMessage, groupRelaySessionKey,
} from './tg-relay-prompt';

describe('промпт хода Telegram через релей', () => {
  it('группа: персона, правила Telegram, блок Linkeon для релея, язык последним', () => {
    const p = buildGroupSystemPrompt({ persona: 'Ты Роман.', lang: 'ru', custom: false });
    expect(p).toContain('Ты Роман.');
    expect(p).toMatch(/простым текстом/);
    expect(p).toMatch(/приложит к ответу сам/);
    expect(p).toMatch(/те же инструменты, что в веб-чате/);
    expect(p).not.toMatch(/\{\{image:/);
    // Директива языка — последней, после персоны: в начале она тонет под русским промптом.
    expect(p).toContain('--- ЯЗЫК ОБЩЕНИЯ ---');
    expect(p.indexOf('--- ЯЗЫК ОБЩЕНИЯ ---')).toBeGreaterThan(p.indexOf('Ты Роман.'));
  });

  it('свой ассистент пользователя — без блока Linkeon, только справка', () => {
    const p = buildGroupSystemPrompt({ persona: 'Я Маркиз.', lang: 'ru', custom: true });
    expect(p).not.toMatch(/--- LINKEON ---/);
    expect(p).toMatch(/linkeon_help/);
  });

  it('тело хода: владелец, дата, профиль и новые реплики группы', () => {
    const m = buildGroupTurnMessage({
      ownerFirstName: 'Дмитрий', nowIso: '2026-12-25T10:00:00.000Z', profile: 'Любит кофе.',
      tail: '[Вася]: сделай таблицу расходов',
    });
    expect(m).toContain('Дмитрий');
    expect(m).toContain('2026-12-25T10:00:00.000Z');
    expect(m).toContain('Любит кофе.');
    expect(m).toMatch(/\[Вася\]: сделай таблицу расходов$/);
  });

  it('без профиля — без пустого блока о владельце', () => {
    const m = buildGroupTurnMessage({ ownerFirstName: 'Д', nowIso: 'x', profile: '', tail: 't' });
    expect(m).not.toMatch(/ЧТО ТЫ УЖЕ ЗНАЕШЬ/);
  });

  it('ключ сессии группы — конфиг, ассистент и язык', () => {
    expect(groupRelaySessionKey('cfg-1', '12', 'ru')).toBe('tg_cfg-1_12_ru');
    expect(groupRelaySessionKey('cfg-1', 'custom:5', 'en')).toBe('tg_cfg-1_custom:5_en');
  });

  it('заметка лички: канал, простой текст, файлы сами, этап 2 — в вебе', () => {
    expect(TELEGRAM_PRIVATE_NOTE).toMatch(/Telegram/);
    expect(TELEGRAM_PRIVATE_NOTE).toMatch(/тот же разговор/);
    expect(TELEGRAM_PRIVATE_NOTE).toMatch(/простым текстом/);
    expect(TELEGRAM_PRIVATE_NOTE).toMatch(/календар/i);
  });
});
```

`src/tg-bot/tg-router.relay-data.spec.ts`:

```ts
import { TgRouterService } from './tg-router.service';

function makeRouter(rows: Record<string, any[]>) {
  const pg = {
    query: jest.fn(async (sql: string) => {
      for (const [k, v] of Object.entries(rows)) if (sql.includes(k)) return { rows: v };
      return { rows: [] };
    }),
  };
  const agents = {
    getAgentByName: jest.fn(async (n: string) => (n === 'Кира' ? { id: 21, name: 'Кира', system_prompt: 'Ты Кира.' } : null)),
    getAgentById: jest.fn(async (id: string) => ({ id: Number(id), name: 'Роман', system_prompt: 'Ты Роман.' })),
  };
  const svc = new TgRouterService(pg as any, null as any, null as any, agents as any, null as any);
  return { svc, pg };
}

describe('данные роутера для хода через релей', () => {
  it('ассистент лички — выбранный в вебе, id как у веб-чата', async () => {
    const { svc } = makeRouter({ preferred_agent: [{ preferred_agent: 'Кира' }] });
    expect(await svc.privateAssistantId({ id: 'c', owner_user_id: 'u1', tg_chat_id: 777 } as any)).toBe('21');
  });

  it('свой ассистент — custom:<id>; не нашёлся выбранный — дефолтный 12', async () => {
    const { svc } = makeRouter({ preferred_agent: [{ preferred_agent: 'Нет такого' }] });
    expect(await svc.privateAssistantId({ id: 'c', owner_user_id: 'u1', tg_chat_id: 777, custom_agent_id: 5 } as any)).toBe('custom:5');
    expect(await svc.privateAssistantId({ id: 'c', owner_user_id: 'u1', tg_chat_id: 777 } as any)).toBe('12');
  });

  it('pendingTail: реплики после последнего ответа бота, по порядку, с именами в группе', async () => {
    const { svc, pg } = makeRouter({
      "role = 'user'": [
        { tg_user_name: 'Вася', content: 'второе' },
        { tg_user_name: 'Петя', content: 'первое' },
      ],
    });
    expect(await svc.pendingTail({ id: 'c' } as any, { names: true })).toBe('[Петя]: первое\n\n[Вася]: второе');
    expect(await svc.pendingTail({ id: 'c' } as any, { names: false })).toBe('первое\n\nвторое');
    expect(String(pg.query.mock.calls[0][0])).toMatch(/role = 'assistant'/);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-relay-prompt.spec.ts src/tg-bot/tg-router.relay-data.spec.ts
git commit -q -m "test(tg-bot): промпт группы и данные роутера для релея (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/(tg-relay-prompt|tg-router\.relay-data)'
```

Expected: FAIL.

- [ ] **Step 3: Промпт**

`src/tg-bot/tg-relay-prompt.ts`:

```ts
import { FACT_CHECK_RULE } from '../chat/fact-check-rule';
import { TOOLS_LIST_NOTE, customAssistantHelpLine, telegramPlatformGuide } from '../chat/platform-guide';
import { LanguageService } from '../common/services/language.service';
import { LINKEON_HELP_CLI_TOOL_NAME } from '../products/products-cli-tool';

/**
 * Промпт хода Telegram через релей (спека 2026-12-25-tg-bot-via-relay-design.md,
 * раздел 1). Релей замораживает системный промпт на сессию (prompt_snapshot):
 * в нём — только постоянное; дата, профиль и новые реплики — в теле хода.
 */

/**
 * Пер-ходовая заметка лички. В теле хода, а не в systemPrompt: у лички он
 * общий с веб-чатом (buildUploadHandoff), и менять его нельзя — сессия одна.
 */
export const TELEGRAM_PRIVATE_NOTE =
  '[Канал: Telegram, личка с ботом. Это тот же разговор, что и в веб-чате Linkeon. Ответ уйдёт в Telegram ' +
  'простым текстом — без markdown-разметки, таблиц и заголовков; созданные файлы и картинки приложатся к ответу ' +
  'сами, ссылки на них не пиши. Календарь и регулярные сообщения здесь пока недоступны — их можно сделать в веб-чате.]';

/** Своя сессия группы: смена ассистента или языка — новая сессия (снимок промпта у релея). */
export function groupRelaySessionKey(configId: string, assistantRef: string, lang: string): string {
  return `tg_${configId}_${assistantRef}_${lang}`;
}

export function buildGroupSystemPrompt(p: { persona: string; lang: string; custom: boolean }): string {
  const io = [
    'Ты отвечаешь в Telegram-группе. Реплики людей приходят с именем автора в квадратных скобках.',
    'Ответ уйдёт в Telegram простым текстом: без markdown-разметки, таблиц и заголовков. Ссылку давай полным адресом https://…',
    'Созданные файлы и картинки бот приложит к ответу сам — ссылки на них не пиши.',
    FACT_CHECK_RULE,
  ].join('\n');
  // Свой ассистент пользователя — без блока о платформе: у такого бота может
  // быть свой бренд (как в старом пути, tg-router.generateReply).
  const platform = p.custom
    ? customAssistantHelpLine(LINKEON_HELP_CLI_TOOL_NAME)
    : `${telegramPlatformGuide(p.lang, { helpTool: LINKEON_HELP_CLI_TOOL_NAME, relay: true })}\n\n${TOOLS_LIST_NOTE}`;
  return `${io}\n\n${platform}\n\n${p.persona.trim()}\n${LanguageService.buildDirective(p.lang)}`;
}

export function buildGroupTurnMessage(p: { ownerFirstName: string; nowIso: string; profile: string; tail: string }): string {
  const parts = [`Владелец бота, который платит за твою работу: ${p.ownerFirstName}. Текущая дата и время: ${p.nowIso}.`];
  if (p.profile) {
    parts.push(
      `ЧТО ТЫ УЖЕ ЗНАЕШЬ О ВЛАДЕЛЬЦЕ (накоплено из его разговоров в Linkeon):\n${p.profile}\n` +
        'Пользуйся этим молча: не переспрашивай то, что здесь есть, и не зачитывай этот список вслух.',
    );
  }
  parts.push(`Новые сообщения в группе — на них ты сейчас отвечаешь:\n${p.tail}`);
  return parts.join('\n\n');
}
```

`LanguageService.buildDirective` — статический (`src/common/services/language.service.ts:56`).

- [ ] **Step 4: Методы роутера**

`src/tg-bot/tg-router.service.ts`, после `resolveSystemPrompt`:

```ts
  /**
   * Ассистент лички в ходе через релей — тот же, что выбран в вебе
   * (preferred_agent), id в формате веб-чата: число или custom:<id>. Правила —
   * как у resolveSystemPrompt: свой ассистент конфига, затем выбранный, затем
   * дефолтный. По этому id личка попадает в общий с вебом разговор (спека
   * 2026-12-25-tg-bot-via-relay, 1а).
   */
  async privateAssistantId(cfg: TgBotConfigRow): Promise<string> {
    if (cfg.custom_agent_id) return `custom:${cfg.custom_agent_id}`;
    const prof = await this.pg.query(
      `SELECT preferred_agent FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`,
      [cfg.owner_user_id],
    );
    const preferred = prof.rows[0]?.preferred_agent;
    const agent = preferred ? await this.agents.getAgentByName(preferred) : null;
    return agent ? String(agent.id) : DEFAULT_AGENT_ID;
  }

  /** Персона и её ссылка (часть ключа сессии группы) для хода через релей. */
  async relayPersona(cfg: TgBotConfigRow): Promise<{ ref: string; systemPrompt: string }> {
    const { systemPrompt } = await this.resolveSystemPrompt(cfg);
    const ref = cfg.custom_agent_id
      ? `custom:${cfg.custom_agent_id}`
      : isPrivateConfig(cfg)
        ? await this.privateAssistantId(cfg)
        : String(cfg.preset_agent_id ?? 'none');
    return { ref, systemPrompt };
  }

  /** Профиль владельца с учётом сольности чата — для тела хода через релей. */
  async ownerProfileForTurn(cfg: TgBotConfigRow): Promise<string> {
    return this.loadOwnerProfile(cfg);
  }

  /**
   * Реплики людей после последнего ответа бота — то, на что отвечает ход.
   * У релея своя сессия: реплики группы, на которые бот не отвечал, и
   * сообщения, пришедшие, пока шёл прошлый ход («минутку»), он не видел.
   * names — «[Имя]: текст» для группы, просто текст для лички.
   */
  async pendingTail(cfg: TgBotConfigRow, opts: { names: boolean }): Promise<string> {
    const r = await this.pg.query(
      `SELECT tg_user_name, content FROM tg_bot_messages
        WHERE config_id = $1 AND role = 'user'
          AND created_at > COALESCE(
            (SELECT max(created_at) FROM tg_bot_messages WHERE config_id = $1 AND role = 'assistant'),
            '-infinity'::timestamptz)
        ORDER BY created_at DESC
        LIMIT 20`,
      [cfg.id],
    );
    const lines = r.rows.reverse().map((row: any) =>
      opts.names ? `[${row.tg_user_name || 'user'}]: ${row.content}` : String(row.content),
    );
    const text = lines.join('\n\n');
    return text.length > 12_000 ? `…\n${text.slice(-12_000)}` : text;
  }

  /** Хвост переписки для холодного старта сессии релея (поле history). */
  async relayHistoryText(cfg: TgBotConfigRow): Promise<string> {
    const history = await this.loadHistory(cfg.id);
    return history.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n');
  }
```

- [ ] **Step 5: Зелёный прогон и коммит**

```bash
git add src/tg-bot/tg-relay-prompt.ts src/tg-bot/tg-router.service.ts
git commit -q -m "feat(tg-bot): промпт группы для релея и данные роутера

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/(tg-relay-prompt|tg-router)'
```

Expected: PASS, прежние спеки роутера — зелёные.

---

### Task 14: `TgRelayTurnService` — сборка хода Telegram

Спека, разделы 1, 1а, 3. Личка — общий с вебом разговор через `buildUploadHandoff`; группа — своя сессия. Права хода — `personal` (правило 26.09: пишет сам владелец и в чате не было никого, кроме него). Перенос старой лички — при первом ходе лички через релей (раздел 6 спеки уточняется в задаче 19).

**Files:**
- Create: `src/tg-bot/tg-relay-files.ts`
- Create: `src/tg-bot/tg-relay-turn.service.ts`
- Test: `src/tg-bot/tg-relay-files.spec.ts`, `src/tg-bot/tg-relay-turn.service.spec.ts`

- [ ] **Step 1: Тесты**

`src/tg-bot/tg-relay-files.spec.ts`:

```ts
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RELAY_MAX_FILES, contentTypeFor, pickRelayFiles, readRelayFiles } from './tg-relay-files';

describe('файлы чата для хода через релей', () => {
  it('сначала вложения хода, потом папка — новые первыми, без повторов', () => {
    const picked = pickRelayFiles(
      [{ path: '/w/new.pdf', size: 10, mtimeMs: 300 }],
      [
        { path: '/w/old.txt', size: 10, mtimeMs: 100 },
        { path: '/w/new.pdf', size: 10, mtimeMs: 300 },
        { path: '/w/mid.docx', size: 10, mtimeMs: 200 },
      ],
    );
    expect(picked).toEqual(['/w/new.pdf', '/w/mid.docx', '/w/old.txt']);
  });

  it('не больше 10 файлов и 50 МБ на ход; крупный пропускается, мелкие идут дальше', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ path: `/w/${i}.txt`, size: 1, mtimeMs: i }));
    expect(pickRelayFiles([], many)).toHaveLength(RELAY_MAX_FILES);
    const big = pickRelayFiles([], [
      { path: '/w/huge.zip', size: 60 * 1024 * 1024, mtimeMs: 3 },
      { path: '/w/small.txt', size: 5, mtimeMs: 2 },
    ]);
    expect(big).toEqual(['/w/small.txt']);
  });

  it('тип по расширению', () => {
    expect(contentTypeFor('a.pdf')).toBe('application/pdf');
    expect(contentTypeFor('a.XLSX')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(contentTypeFor('a.bin')).toBe('application/octet-stream');
  });

  it('readRelayFiles читает вложения и папку чата со служебными каталогами в стороне', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgrelay-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
    fs.mkdirSync(path.join(dir, '.cache'));
    fs.writeFileSync(path.join(dir, '.cache', 'x'), 'X');
    const files = readRelayFiles([path.join(dir, 'a.txt')], dir);
    expect(files.map((f) => f.name)).toEqual(['a.txt']);
    expect(files[0].buffer.toString()).toBe('A');
    expect(files[0].contentType).toBe('text/plain');
  });
});
```

`src/tg-bot/tg-relay-turn.service.spec.ts`:

```ts
import { verifyLinkeonToolToken } from '../mcp/linkeon-tool.token';
import { verifyProductToolToken } from '../products/product-tool.token';
import { TgRelayTurnService, TgWebBusyError } from './tg-relay-turn.service';
import { TELEGRAM_PRIVATE_NOTE } from './tg-relay-prompt';

const PRIVATE = { id: 'cfg-p', owner_user_id: 'u1', tg_chat_id: 777, preset_agent_id: '12' } as any;
const GROUP = { id: 'cfg-g', owner_user_id: 'u1', tg_chat_id: -100500, preset_agent_id: '12' } as any;

function make(opts: { idle?: boolean; claim?: boolean; legacyRows?: number; brief?: any } = {}) {
  const chat = {
    buildUploadHandoff: jest.fn(async () => ({
      baseSessionId: 'u1_12_ru', sessionId: 'u1_12_ru', systemPrompt: 'ВЕБ-ПЕРСОНА', history: 'хвост веба',
      uploadContext: 'память загрузок', products: { products_token: 'web', products_mcp_url: 'x' },
      linkeon: { linkeon_token: 'web', linkeon_mcp_url: 'x' }, profilingBlocks: {}, userLanguage: 'ru',
    })),
    finalizeUploadHandoffForDispatch: jest.fn(async (_u: string, h: any) => ({ ...h, sessionId: 'u1_12_ru_p' })),
    waitConversationIdle: jest.fn(async (_s: string, _u: string, _a: string, _t: number, sleep: any) => {
      if (opts.idle === false) { await sleep(1); return false; }
      return true;
    }),
    runChannelTurn: jest.fn(async () => ({ text: 'Готово', failed: false, tokens: 720, usd: 0.1, files: [], durationMs: 5 })),
    saveChannelRow: jest.fn(async () => {}),
    taleridAgentFields: jest.fn(async () => ({ token: 'tid', mcpUrl: 'https://tid' })),
  };
  const router = {
    ownerLanguage: jest.fn(async () => 'ru'),
    pendingTail: jest.fn(async (_c: any, o: any) => (o.names ? '[Вася]: сделай таблицу' : 'сделай таблицу')),
    privateAssistantId: jest.fn(async () => '12'),
    relayPersona: jest.fn(async () => ({ ref: '12', systemPrompt: 'Ты Роман.' })),
    ownerProfileForTurn: jest.fn(async () => 'Любит кофе.'),
    relayHistoryText: jest.fn(async () => 'USER: [Вася]: привет'),
  };
  const store = new Map<string, any>(opts.brief ? [['private_legacy:cfg-p', opts.brief]] : []);
  const settings = {
    mode: jest.fn(async () => 'on'),
    claim: jest.fn(async (k: string, v: any) => {
      if (opts.claim === false || store.has(k)) return false;
      store.set(k, v); return true;
    }),
    getJson: jest.fn(async (k: string) => store.get(k) ?? null),
    setJson: jest.fn(async (k: string, v: any) => { store.set(k, v); }),
  };
  const pg = {
    query: jest.fn(async (sql: string) => {
      if (/INSERT INTO custom_chat_history/.test(sql)) return { rowCount: opts.legacyRows ?? 0, rows: [] };
      if (/max\(created_at\)/.test(sql)) return { rows: [{ until: '2026-12-24T10:00:00.000Z' }] };
      if (/FROM tg_bot_messages/.test(sql)) return { rows: [{ role: 'user', content: 'идея про сад' }, { role: 'assistant', content: 'записал' }] };
      return { rows: [] };
    }),
  };
  const svc = new TgRelayTurnService(pg as any, settings as any, router as any, chat as any);
  return { svc, chat, router, settings, store, pg };
}

const input = (cfg: any, personal: boolean, extra: any = {}) => ({
  cfg, ownerFirstName: 'Дмитрий', personal, attachments: [], workspace: null, turn: 'turn-1',
  onTool: jest.fn(), onWaitingWeb: jest.fn(), ...extra,
});

describe('TgRelayTurnService: личка — общий с вебом разговор', () => {
  it('сессия, персона и хвост — из handoff веба; заметка Telegram и реплики — в теле', async () => {
    const { svc, chat } = make();
    const out = await svc.generate(input(PRIVATE, true));
    const p = (chat.runChannelTurn as jest.Mock).mock.calls[0][0];
    expect(chat.buildUploadHandoff).toHaveBeenCalledWith({ userId: 'u1', assistantId: '12' });
    expect(p.relaySid).toBe('u1_12_ru_p');
    expect(p.conversationAssistantId).toBe('12');
    expect(p.systemPrompt).toBe('ВЕБ-ПЕРСОНА');
    expect(p.history).toBe('хвост веба');
    expect(p.message).toContain('память загрузок');
    expect(p.message).toContain(TELEGRAM_PRIVATE_NOTE);
    expect(p.message.endsWith('сделай таблицу')).toBe(true);
    expect(out.conversation).toEqual({ assistantId: '12' });
  });

  it('владелец: права full, продукты канала telegram без help, Taler ID есть', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, true));
    const p = (chat.runChannelTurn as jest.Mock).mock.calls[0][0];
    expect(verifyLinkeonToolToken(p.linkeon.linkeon_token)).toMatchObject({ channel: 'telegram', scope: 'full' });
    const prod = verifyProductToolToken(p.products.products_token);
    expect(prod.channel).toBe('telegram');
    expect(prod.scope).toBeUndefined();
    expect(prod.turn).toBe('turn-1');
    expect(p.talerid).toEqual({ token: 'tid', mcpUrl: 'https://tid' });
  });

  it('пересланное (не личный ход): guest, продукты help, без Taler ID', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, false));
    const p = (chat.runChannelTurn as jest.Mock).mock.calls[0][0];
    expect(verifyLinkeonToolToken(p.linkeon.linkeon_token).scope).toBe('guest');
    expect(verifyProductToolToken(p.products.products_token).scope).toBe('help');
    expect(p.talerid).toBeNull();
    expect(chat.taleridAgentFields).not.toHaveBeenCalled();
  });

  it('реплика человека пишется в ленту веба после хода', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, true));
    expect(chat.saveChannelRow).toHaveBeenCalledWith('u1', '12', 'human', 'сделай таблицу', 'telegram');
    const runOrder = (chat.runChannelTurn as jest.Mock).mock.invocationCallOrder[0];
    const saveOrder = (chat.saveChannelRow as jest.Mock).mock.invocationCallOrder[0];
    expect(saveOrder).toBeGreaterThan(runOrder);
  });

  it('в вебе идёт ход и не кончился — TgWebBusyError, статус показан, ход не начат', async () => {
    const { svc, chat } = make({ idle: false });
    const i = input(PRIVATE, true);
    await expect(svc.generate(i)).rejects.toBeInstanceOf(TgWebBusyError);
    expect(i.onWaitingWeb).toHaveBeenCalledTimes(1);
    expect(chat.runChannelTurn).not.toHaveBeenCalled();
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
  });
});

describe('TgRelayTurnService: перенос старой лички', () => {
  it('первый ход: ключ занят, строки до последнего ответа бота — в ленту, блок «до объединения» в теле', async () => {
    const { svc, chat, pg, store } = make({ legacyRows: 2 });
    await svc.generate(input(PRIVATE, true));
    const ins = (pg.query as jest.Mock).mock.calls.find(([s]) => /INSERT INTO custom_chat_history/.test(s));
    expect(ins[0]).toMatch(/'telegram'/);
    expect(ins[0]).toMatch(/m\.created_at <= \$5/);
    const p = (chat.runChannelTurn as jest.Mock).mock.calls[0][0];
    expect(p.message).toMatch(/до объединения/);
    expect(p.message).toContain('идея про сад');
    expect(store.get('private_legacy:cfg-p')).toMatchObject({ briefPending: false, rows: 2 });
  });

  it('уже перенесено и подано — ни переноса, ни блока', async () => {
    const { svc, chat, pg } = make({ brief: { state: 'done', briefPending: false } });
    await svc.generate(input(PRIVATE, true));
    expect((pg.query as jest.Mock).mock.calls.some(([s]) => /INSERT INTO custom_chat_history/.test(s))).toBe(false);
    expect((chat.runChannelTurn as jest.Mock).mock.calls[0][0].message).not.toMatch(/до объединения/);
  });

  it('ход упал — блок остаётся к подаче', async () => {
    const { svc, chat, store } = make({ legacyRows: 1 });
    (chat.runChannelTurn as jest.Mock).mockResolvedValueOnce({ text: '', failed: true, failReason: 'x', tokens: 0, usd: 0, files: [], durationMs: 1 });
    await svc.generate(input(PRIVATE, true));
    expect(store.get('private_legacy:cfg-p').briefPending).toBe(true);
  });
});

describe('TgRelayTurnService: группа — своя сессия', () => {
  it('ключ tg_<id>_<ассистент>_<язык>, промпт группы, реплики с именами, без общего разговора', async () => {
    const { svc, chat } = make();
    const out = await svc.generate(input(GROUP, false));
    const p = (chat.runChannelTurn as jest.Mock).mock.calls[0][0];
    expect(p.relaySid).toBe('tg_cfg-g_12_ru');
    expect(p.conversationAssistantId).toBeUndefined();
    expect(p.systemPrompt).toContain('Ты Роман.');
    expect(p.systemPrompt).toMatch(/Telegram-группе/);
    expect(p.history).toBe('USER: [Вася]: привет');
    expect(p.message).toContain('Дмитрий');
    expect(p.message).toContain('Любит кофе.');
    expect(p.message).toMatch(/\[Вася\]: сделай таблицу$/);
    expect(out.conversation).toBeNull();
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
    expect(chat.buildUploadHandoff).not.toHaveBeenCalled();
  });
});

describe('routeFor', () => {
  it('по режиму настроек', async () => {
    const { svc, settings } = make();
    (settings.mode as jest.Mock).mockResolvedValueOnce('owner');
    expect(await svc.routeFor(false)).toBe('legacy');
    (settings.mode as jest.Mock).mockResolvedValueOnce('owner');
    expect(await svc.routeFor(true)).toBe('relay');
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-relay-files.spec.ts src/tg-bot/tg-relay-turn.service.spec.ts
git commit -q -m "test(tg-bot): сборка хода Telegram через релей (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-relay-(files|turn)'
```

Expected: FAIL — модулей нет.

- [ ] **Step 3: Файлы чата**

`src/tg-bot/tg-relay-files.ts`:

```ts
import * as fs from 'fs';
import * as path from 'path';
import type { ChannelTurnFile } from '../chat/chat.service';

/**
 * Какие файлы чата уходят в ход релея (спека 2026-12-25-tg-bot-via-relay,
 * раздел 1 «Вложения»). Релей между ходами загрузки не хранит, поэтому с
 * каждым ходом — вложения хода и папка чата, новые первыми, в пределах
 * лимита релея (upload.array("files", 10)) и потолка на ход.
 */
export const RELAY_MAX_FILES = 10;
export const RELAY_MAX_BYTES = 50 * 1024 * 1024;

const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'venv', '.venv']);

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
};

export function contentTypeFor(name: string): string {
  return TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

export interface FileStat { path: string; size: number; mtimeMs: number }

export function pickRelayFiles(current: FileStat[], workspace: FileStat[]): string[] {
  const seen = new Set<string>();
  const ordered = [...current, ...[...workspace].sort((a, b) => b.mtimeMs - a.mtimeMs)];
  const out: string[] = [];
  let total = 0;
  for (const f of ordered) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    if (out.length >= RELAY_MAX_FILES) break;
    if (total + f.size > RELAY_MAX_BYTES) continue;
    out.push(f.path);
    total += f.size;
  }
  return out;
}

function statOf(p: string): FileStat | null {
  try {
    const s = fs.statSync(p);
    return s.isFile() ? { path: p, size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

function listWorkspace(dir: string | null): FileStat[] {
  if (!dir) return [];
  const out: FileStat[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      const st = e.isFile() ? statOf(full) : null;
      if (st) out.push(st);
    }
  };
  walk(dir);
  return out;
}

/** Вложения хода и папка чата — буферами для multipart. Нечитаемое пропускается. */
export function readRelayFiles(attachments: string[], workspace: string | null): ChannelTurnFile[] {
  const current = attachments.map(statOf).filter((x): x is FileStat => x !== null);
  const picked = pickRelayFiles(current, listWorkspace(workspace));
  const files: ChannelTurnFile[] = [];
  for (const p of picked) {
    try {
      files.push({ name: path.basename(p), buffer: fs.readFileSync(p), contentType: contentTypeFor(p) });
    } catch { /* файл пропал между stat и чтением — без него */ }
  }
  return files;
}
```

- [ ] **Step 4: Сервис хода**

`src/tg-bot/tg-relay-turn.service.ts`:

```ts
import { Injectable, Logger } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';
import { ChatService } from '../chat/chat.service';
import { linkeonRelayFields } from '../chat/linkeon-relay-fields';
import { productsRelayFields } from '../chat/products-relay-fields';
import { TgBotConfigRow } from './tg-config.service';
import { TgRouterService } from './tg-router.service';
import { TgRelaySettings, relayRouteFor } from './tg-relay-settings';
import { isPrivateConfig } from './tg-chat-kind';
import { readRelayFiles } from './tg-relay-files';
import {
  TELEGRAM_PRIVATE_NOTE, buildGroupSystemPrompt, buildGroupTurnMessage, groupRelaySessionKey,
} from './tg-relay-prompt';

/** Сколько личка ждёт конца хода в вебе, прежде чем сказать «напишите позже». */
export const WEB_WAIT_MS = 30 * 60 * 1000;
const LEGACY_BRIEF_MAX = 12_000;
const legacyKey = (configId: string) => `private_legacy:${configId}`;

/** Разговор лички занят ходом в веб-чате дольше WEB_WAIT_MS. */
export class TgWebBusyError extends Error {
  constructor() {
    super('web conversation busy');
    this.name = 'TgWebBusyError';
  }
}

export interface TgRelayTurnInput {
  cfg: TgBotConfigRow;
  ownerFirstName: string;
  /** Личные инструменты этому ходу (правило 26.09 — productsOwnerForTurn). */
  personal: boolean;
  attachments: string[];
  workspace: string | null;
  /** Метка хода — по ней забираются карточки продуктов этого хода. */
  turn: string;
  onTool: (tool: string) => void;
  /** Личка ждёт конца хода в вебе — показать статус. */
  onWaitingWeb?: () => void;
}

export interface TgRelayTurnOutput {
  text: string;
  failed: boolean;
  failReason?: string;
  tokens: number;
  usd: number;
  files: Array<{ name: string; url: string }>;
  /** Общий с вебом разговор (личка): куда писать ответ в ленту. Группа — null. */
  conversation: { assistantId: string } | null;
}

/**
 * Ход Telegram-бота через релей — те же инструменты, что в веб-чате (спека
 * 2026-12-25-tg-bot-via-relay-design.md). Личка — общий с вебом разговор:
 * ключ сессии, персона и хвост из ChatService.buildUploadHandoff. Группа —
 * своя сессия и свой промпт (tg-relay-prompt.ts). Сам ход — runChannelTurn.
 */
@Injectable()
export class TgRelayTurnService {
  private readonly logger = new Logger(TgRelayTurnService.name);

  constructor(
    private readonly pg: PgService,
    private readonly settings: TgRelaySettings,
    private readonly router: TgRouterService,
    private readonly chat: ChatService,
  ) {}

  async routeFor(personal: boolean): Promise<'relay' | 'legacy'> {
    return relayRouteFor(await this.settings.mode(), personal);
  }

  async generate(i: TgRelayTurnInput): Promise<TgRelayTurnOutput> {
    const owner = i.cfg.owner_user_id;
    const lang = await this.router.ownerLanguage(i.cfg);
    const linkeonOpts = { channel: 'telegram' as const, scope: i.personal ? ('full' as const) : ('guest' as const) };
    const products = productsRelayFields(
      owner,
      {
        lang,
        client: 'telegram',
        agent: i.cfg.custom_agent_id ? 'custom' : 'staff',
        ...(i.personal ? { turn: i.turn } : { scope: 'help' as const }),
      },
      'telegram',
    );
    const files = readRelayFiles(i.attachments, i.workspace);
    return isPrivateConfig(i.cfg)
      ? this.privateTurn(i, owner, linkeonOpts, products, files)
      : this.groupTurn(i, owner, lang, linkeonOpts, products, files);
  }

  /** Ответ лички — в ленту веба: тот же разговор (раздел 1а). Файлы — строками «Скачать», как в вебе. */
  async recordConversationReply(
    cfg: TgBotConfigRow, assistantId: string, text: string, files: Array<{ name: string; url: string }>, tokens: number,
  ): Promise<void> {
    const lines = files.map((f) => `[Скачать ${f.name}](${f.url})`);
    const content = [text.trim(), lines.join('\n')].filter(Boolean).join('\n\n');
    await this.chat.saveChannelRow(cfg.owner_user_id, assistantId, 'ai', content, 'telegram', tokens);
  }

  private async privateTurn(
    i: TgRelayTurnInput, owner: string, linkeonOpts: { channel: 'telegram'; scope: 'full' | 'guest' },
    products: { products_token: string; products_mcp_url: string }, files: ReturnType<typeof readRelayFiles>,
  ): Promise<TgRelayTurnOutput> {
    const assistantId = await this.router.privateAssistantId(i.cfg);
    let handoff = await this.chat.buildUploadHandoff({ userId: owner, assistantId });
    let notified = false;
    const idle = await this.chat.waitConversationIdle(handoff.sessionId, owner, assistantId, WEB_WAIT_MS, async (ms) => {
      if (!notified) { notified = true; i.onWaitingWeb?.(); }
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
    if (!idle) throw new TgWebBusyError();

    await this.migrateLegacyPrivate(i.cfg, assistantId);
    const brief = await this.legacyBrief(i.cfg);
    const tail = await this.router.pendingTail(i.cfg, { names: false });
    // Последняя проверка согласия на профиль — непосредственно перед отправкой.
    handoff = await this.chat.finalizeUploadHandoffForDispatch(owner, handoff);
    const talerid = i.personal ? await this.chat.taleridAgentFields(owner) : null;
    const message = [brief, handoff.uploadContext, TELEGRAM_PRIVATE_NOTE, tail].filter(Boolean).join('\n\n');

    const r = await this.chat.runChannelTurn({
      userId: owner,
      relaySid: handoff.sessionId,
      conversationAssistantId: assistantId,
      systemPrompt: handoff.systemPrompt,
      history: handoff.history,
      message,
      files,
      products,
      linkeon: linkeonRelayFields(owner, handoff.sessionId, linkeonOpts),
      talerid,
      onTool: i.onTool,
      billingContext: 'tg',
      alertAssistantId: assistantId,
    });
    // Реплика человека — в ленту веба после хода: если ход не начался (занято),
    // её запишет следующий ход в своём хвосте, без задвоения.
    await this.chat.saveChannelRow(owner, assistantId, 'human', tail, 'telegram')
      .catch((e: any) => this.logger.warn(`реплика лички не записана в ленту (config ${i.cfg.id}): ${e?.message}`));
    if (brief && !r.failed) await this.markBriefDelivered(i.cfg);
    return { text: r.text, failed: r.failed, failReason: r.failReason, tokens: r.tokens, usd: r.usd, files: r.files, conversation: { assistantId } };
  }

  private async groupTurn(
    i: TgRelayTurnInput, owner: string, lang: string, linkeonOpts: { channel: 'telegram'; scope: 'full' | 'guest' },
    products: { products_token: string; products_mcp_url: string }, files: ReturnType<typeof readRelayFiles>,
  ): Promise<TgRelayTurnOutput> {
    const persona = await this.router.relayPersona(i.cfg);
    const relaySid = groupRelaySessionKey(String(i.cfg.id), persona.ref, lang);
    const [profile, tail, history] = await Promise.all([
      this.router.ownerProfileForTurn(i.cfg),
      this.router.pendingTail(i.cfg, { names: true }),
      this.router.relayHistoryText(i.cfg),
    ]);
    const r = await this.chat.runChannelTurn({
      userId: owner,
      relaySid,
      systemPrompt: buildGroupSystemPrompt({ persona: persona.systemPrompt, lang, custom: !!i.cfg.custom_agent_id }),
      history,
      message: buildGroupTurnMessage({ ownerFirstName: i.ownerFirstName, nowIso: new Date().toISOString(), profile, tail }),
      files,
      products,
      linkeon: linkeonRelayFields(owner, relaySid, linkeonOpts),
      talerid: null,
      onTool: i.onTool,
      billingContext: 'tg',
      alertAssistantId: persona.ref,
    });
    return { text: r.text, failed: r.failed, failReason: r.failReason, tokens: r.tokens, usd: r.usd, files: r.files, conversation: null };
  }

  /**
   * Разово: переписка лички за 30 дней — в ленту веба ассистента, выбранного
   * сейчас (решение владельца 25.12: перенести и подать ассистенту). Граница —
   * последний ответ бота: реплики после него — хвост текущего хода, их
   * запишет сам ход. Ключ занимается ДО вставки (claim) — повторный ход
   * второй раз не перенесёт; сбой между claim и вставкой оставит пустой
   * перенос — честно хуже, но без задвоения.
   */
  private async migrateLegacyPrivate(cfg: TgBotConfigRow, assistantId: string): Promise<void> {
    const key = legacyKey(String(cfg.id));
    if (!(await this.settings.claim(key, { state: 'migrating' }))) return;
    try {
      const b = await this.pg.query(
        `SELECT max(created_at) AS until FROM tg_bot_messages WHERE config_id = $1 AND role = 'assistant'`,
        [cfg.id],
      );
      const until: string | null = b.rows[0]?.until ? new Date(b.rows[0].until).toISOString() : null;
      let rows = 0;
      if (until) {
        const agentNum = /^\d+$/.test(assistantId) ? parseInt(assistantId, 10) : null;
        const r = await this.pg.query(
          `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type, tokens_used, channel, created_at)
           SELECT $1, CASE WHEN m.role = 'user' THEN 'human' ELSE 'ai' END, $2, m.content, 'text',
                  COALESCE(m.tokens_charged, 0), 'telegram', m.created_at
             FROM tg_bot_messages m
            WHERE m.config_id = $3 AND m.role IN ('user', 'assistant')
              AND m.created_at > now() - interval '30 days'
              AND EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $4 AND u.state = 'active')
              AND m.created_at <= $5
            ORDER BY m.created_at`,
          [`${cfg.owner_user_id}_${assistantId}`, agentNum, cfg.id, cfg.owner_user_id, until],
        );
        rows = r.rowCount ?? 0;
      }
      await this.settings.setJson(key, { state: 'done', assistantId, until, rows, briefPending: rows > 0 });
      this.logger.log(`личка config ${cfg.id}: перенесено в ленту веба ${rows} строк`);
    } catch (e: any) {
      this.logger.warn(`перенос лички config ${cfg.id} не удался: ${e?.message}`);
      await this.settings.setJson(key, { state: 'failed', error: String(e?.message ?? e).slice(0, 200), briefPending: false });
    }
  }

  /** Блок «до объединения» — один раз, в первом общем ходе после переноса. */
  private async legacyBrief(cfg: TgBotConfigRow): Promise<string> {
    const st = await this.settings.getJson<any>(legacyKey(String(cfg.id)));
    if (!st?.briefPending || !st.until) return '';
    const r = await this.pg.query(
      `SELECT role, content FROM tg_bot_messages
        WHERE config_id = $1 AND role IN ('user', 'assistant')
          AND created_at > now() - interval '30 days' AND created_at <= $2
        ORDER BY created_at`,
      [cfg.id, st.until],
    );
    let text = r.rows.map((m: any) => `${m.role === 'user' ? 'Человек' : 'Ты'}: ${m.content}`).join('\n\n');
    if (!text) return '';
    if (text.length > LEGACY_BRIEF_MAX) text = `…\n${text.slice(-LEGACY_BRIEF_MAX)}`;
    return (
      'Что человек писал вам в Telegram до объединения разговоров (личка с ботом, последние 30 дней). ' +
      'Это уже было — учитывай как контекст, отдельно на это не отвечай:\n' + text
    );
  }

  private async markBriefDelivered(cfg: TgBotConfigRow): Promise<void> {
    const key = legacyKey(String(cfg.id));
    const st = (await this.settings.getJson<any>(key)) ?? {};
    await this.settings.setJson(key, { ...st, briefPending: false, briefAt: new Date().toISOString() });
  }
}
```

В `TgBotConfigRow` (`src/tg-bot/tg-config.service.ts`) `id`, `tg_chat_id`, `preset_agent_id`, `custom_agent_id` — строки (`tg_chat_id` и агенты — `| null`); `isPrivateConfig` сравнивает `Number(tg_chat_id) > 0`, поэтому числа в тестах тоже годятся.

- [ ] **Step 5: Зелёный прогон и коммит, tsc**

```bash
git add src/tg-bot/tg-relay-files.ts src/tg-bot/tg-relay-turn.service.ts
git commit -q -m "feat(tg-bot): TgRelayTurnService — личка общим разговором, группа своей сессией

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-relay-'
```

Expected: PASS. В тесте переноса мок отвечает на `max(created_at)` раньше, чем на `FROM tg_bot_messages` — порядок условий в моке важен, не менять. Дельта tsc — пусто.

---

### Task 15: Списание хода релея

Спека, раздел 4. Стоимость хода уже в токенах по формуле веба; озвучка — как раньше, по курсу живых денег.

**Files:**
- Modify: `src/tg-bot/tg-billing.service.ts` (после `tokensForTurn`)
- Test: `src/tg-bot/tg-billing.relay.spec.ts`

- [ ] **Step 1: Тест**

```ts
import { TgBillingService } from './tg-billing.service';
import { CASH_TOKENS_PER_USD } from '../common/billing-rates';

describe('списание хода релея', () => {
  const b = Object.create(TgBillingService.prototype) as TgBillingService;
  it('токены хода как есть, озвучка — по курсу живых денег', () => {
    expect(b.tokensForRelayTurn(720, 0)).toBe(720);
    expect(b.tokensForRelayTurn(720, 0.01)).toBe(720 + Math.ceil(0.01 * CASH_TOKENS_PER_USD));
  });
  it('отрицательное или NaN — ноль, а не списание вверх ногами', () => {
    expect(b.tokensForRelayTurn(-5, 0)).toBe(0);
    expect(b.tokensForRelayTurn(Number.NaN, 0)).toBe(0);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-billing.relay.spec.ts
git commit -q -m "test(tg-bot): списание хода релея (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-billing'
```

Expected: FAIL.

- [ ] **Step 3: Реализация**

```ts
  /**
   * Ход через релей (спека 2026-12-25-tg-bot-via-relay, раздел 4): стоимость
   * хода уже в токенах — ChatService.runChannelTurn считает её той же формулой,
   * что веб-ход (computeSdkCharge от turnCostUsd, курс SEAT_TOKENS_PER_USD).
   * Озвучка — как в tokensForTurn, по курсу живых денег.
   */
  tokensForRelayTurn(turnTokens: number, cashUsd: number): number {
    const t = Number.isFinite(turnTokens) && turnTokens > 0 ? Math.ceil(turnTokens) : 0;
    return t + Math.ceil(Math.max(0, cashUsd) * CASH_TOKENS_PER_USD);
  }
```

- [ ] **Step 4: Зелёный прогон и коммит**

```bash
git add src/tg-bot/tg-billing.service.ts
git commit -q -m "feat(tg-bot): tokensForRelayTurn

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-billing'
```

Expected: PASS.

---

### Task 16: Встройка в `TgBotService` — выбор пути, доставка, списание, запись

Спека, разделы 1, 1а, 2, 4, 5.

**Files:**
- Modify: `src/tg-bot/tg-bot.service.ts` (импорты; конструктор — последний параметр; ход ~стр. 1255-1395; новые методы `deliverRelayExtras`, `notifyWebBusy` рядом с `recordTurnFailure`)
- Test: `src/tg-bot/tg-bot.relay-delivery.spec.ts`, `src/tg-bot/tg-bot.relay-wiring.spec.ts`

- [ ] **Step 1: Тесты**

`src/tg-bot/tg-bot.relay-delivery.spec.ts`:

```ts
import { TgBotService } from './tg-bot.service';
import { splitRelayReply } from './tg-relay-reply';

jest.mock('../common/net/own-media', () => ({
  fetchMediaBytes: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { fetchMediaBytes } = require('../common/net/own-media');

function make() {
  const pg = { query: jest.fn(async () => ({ rows: [] })) };
  const grammy = {
    sendChatAction: jest.fn(async () => {}),
    sendDocument: jest.fn(async () => ({})),
    sendMessage: jest.fn(async () => ({})),
    editMessageText: jest.fn(async () => ({})),
  };
  const router = { persistTurnFailure: jest.fn(async () => {}) };
  const svc = new TgBotService(
    pg as any, {} as any, {} as any, {} as any, router as any, {} as any, {} as any, {} as any, {} as any,
    grammy as any, {} as any, {} as any, {} as any,
  );
  const photo = jest.spyOn(svc as any, 'sendPhotoFromUrl').mockResolvedValue(undefined);
  return { svc, pg, grammy, router, photo };
}
const CFG = { id: 'cfg-1', owner_user_id: 'u1', tg_chat_id: 777 } as any;
const MSG = { chat: { id: 777 }, message_id: 5 };

afterEach(() => jest.clearAllMocks());

describe('доставка хода релея', () => {
  it('картинка — фото, видео — в очередь бота, файл — документом с байтами', async () => {
    const { svc, pg, grammy, photo } = make();
    fetchMediaBytes.mockResolvedValue({ data: Buffer.from('XLSX'), contentType: 'application/octet-stream' });
    const parts = splitRelayReply('![](https://s3/a.png)\n[VIDEO_JOB:0b8c3f2e-1111-4222-8333-944445555666]\nГотово');
    await (svc as any).deliverRelayExtras(CFG, MSG, parts, [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }], 'ru');
    expect(photo).toHaveBeenCalledWith(777, 'https://s3/a.png', { reply_to_message_id: 5 });
    const ins = (pg.query as jest.Mock).mock.calls.find(([s]) => /INSERT INTO tg_bot_video_jobs/.test(s));
    expect(ins[1]).toEqual(['0b8c3f2e-1111-4222-8333-944445555666', 777, 5, 'cfg-1']);
    expect(grammy.sendDocument).toHaveBeenCalledWith(777, Buffer.from('XLSX'), 'plan.xlsx', { reply_to_message_id: 5 });
  });

  it('файл больше предела Telegram — ссылкой', async () => {
    const { svc, grammy } = make();
    fetchMediaBytes.mockRejectedValue(Object.assign(new Error('ответ больше допустимого'), { code: 'ERR_TOO_LARGE' }));
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), [{ name: 'big.zip', url: 'https://s3/big.zip' }], 'ru');
    expect(grammy.sendDocument).not.toHaveBeenCalled();
    expect(grammy.sendMessage).toHaveBeenCalledWith(777, 'big.zip: https://s3/big.zip', {});
  });

  it('прочий сбой отправки — сообщение в чат, а не тишина', async () => {
    const { svc, grammy } = make();
    fetchMediaBytes.mockRejectedValue(new Error('ECONNRESET'));
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }], 'ru');
    expect(String(grammy.sendMessage.mock.calls[0][1])).toContain('plan.xlsx');
  });

  it('личка занята вебом: статус объясняет про веб-чат, след в истории закрывает детектор молчания', async () => {
    const { svc, grammy, router } = make();
    await (svc as any).notifyWebBusy(CFG, 777, 42, 'ru');
    expect(grammy.editMessageText).toHaveBeenCalledWith(777, 42, expect.stringContaining('веб-чате'));
    expect(router.persistTurnFailure).toHaveBeenCalledWith(CFG, expect.stringContaining('веб-чат'));
  });

  it('группа: обычное «минутку», без упоминания веб-чата; без статуса — новым сообщением', async () => {
    const { svc, grammy } = make();
    await (svc as any).notifyWebBusy({ ...CFG, tg_chat_id: '-100500' }, -100500, null, 'ru');
    const [, text] = grammy.sendMessage.mock.calls[0];
    expect(text).toMatch(/Минутку/);
    expect(text).not.toMatch(/веб-чате/);
  });
});
```

`src/tg-bot/tg-bot.relay-wiring.spec.ts`:

```ts
import * as fs from 'fs';
import * as path from 'path';

/**
 * Ход TgBotService большой и проверяется по частям: доставка — в
 * tg-bot.relay-delivery.spec.ts, сборка хода — tg-relay-turn.service.spec.ts.
 * Здесь — что ход вообще идёт через них и в нужных местах.
 */
const src = fs.readFileSync(path.join(__dirname, 'tg-bot.service.ts'), 'utf8');

describe('TgBotService: ход через релей встроен', () => {
  it('путь выбирает routeFor по правам хода, ход собирает relayTurn.generate', () => {
    expect(src).toMatch(/this\.relayTurn\.routeFor\(!!productsOwner\)/);
    expect(src).toMatch(/this\.relayTurn!?\.generate\(\{/);
  });
  it('занятый вебом разговор — notifyWebBusy и выход без списания', () => {
    expect(src).toMatch(/e instanceof TgWebBusyError \|\| e instanceof RelaySessionBusyError/);
    expect(src).toMatch(/await this\.notifyWebBusy\(/);
  });
  it('ответ релея: splitRelayReply, доставка extras, списание tokensForRelayTurn, история и лента', () => {
    expect(src).toMatch(/splitRelayReply\(reply\.text\)/);
    expect(src).toMatch(/await this\.deliverRelayExtras\(/);
    expect(src).toMatch(/this\.billing\.tokensForRelayTurn\(relayReply\.tokens, voiceTtsCostUsd\)/);
    expect(src).toMatch(/relayHistoryText\(relayParts, relayReply!?\.files\)/);
    expect(src).toMatch(/recordConversationReply\(/);
  });
  it('маркеры {{…}} и папка чата — только старый путь', () => {
    expect(src).toMatch(/this\.extractOutgoingMarkers\(relayParts \? '' : reply\.text\)/);
    expect(src).toMatch(/!relayParts && workspace/);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-bot.relay-delivery.spec.ts src/tg-bot/tg-bot.relay-wiring.spec.ts
git commit -q -m "test(tg-bot): встройка хода через релей (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-bot\.relay-'
```

Expected: FAIL.

- [ ] **Step 3: Импорты и конструктор**

В импорты `src/tg-bot/tg-bot.service.ts`:

```ts
import { RelaySessionBusyError } from '../chat/chat.service';
import { TgRelayTurnOutput, TgRelayTurnService, TgWebBusyError } from './tg-relay-turn.service';
import { RelayReplyParts, relayHistoryText, splitRelayReply } from './tg-relay-reply';
```

Последний параметр конструктора, после `shortsYoutube`:

```ts
    // Ход через релей (спека 2026-12-25-tg-bot-via-relay). Последним и
    // @Optional: спеки собирают сервис позиционно. Что модуль его подставляет,
    // видно по предупреждению в onModuleInit; без него бот работает старым путём.
    @Optional() private readonly relayTurn?: TgRelayTurnService,
```

Константа рядом с другими статическими полями класса:

```ts
  /** Предел файла, который бот может загрузить в Telegram (Bot API). */
  private static readonly TELEGRAM_DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;
```

- [ ] **Step 4: Выбор пути и вызов**

Заменить блок от `let reply: { text: string; costUsd: number };` до конца его `catch` (сейчас ~стр. 1255-1270):

```ts
      let reply: { text: string; costUsd: number };
      // Ход через релей (спека 2026-12-25-tg-bot-via-relay): те же инструменты,
      // что в веб-чате. Путь выбирают переключатель tg_bot_settings.relay_mode и
      // права хода — то же правило 26.09, что для продуктов (productsOwner).
      let relayReply: TgRelayTurnOutput | null = null;
      try {
        const viaRelay = this.relayTurn ? (await this.relayTurn.routeFor(!!productsOwner)) === 'relay' : false;
        if (viaRelay) {
          relayReply = await this.relayTurn!.generate({
            cfg,
            ownerFirstName,
            personal: !!productsOwner,
            attachments,
            workspace,
            turn: productsTurn,
            onTool: (tool) => { editStatus(labelFor(tool)).catch(() => {}); },
            onWaitingWeb: () => { editStatus(tgText(turnLang, 'relay_waiting_web')).catch(() => {}); },
          });
          if (relayReply.failed) throw new Error(`relay turn failed: ${relayReply.failReason ?? 'unknown'}`);
          reply = { text: relayReply.text, costUsd: relayReply.usd };
        } else {
          reply = await this.router.generateReply(cfg, ownerFirstName, attachments, (ev) => {
            if (ev.kind === 'tool_use') editStatus(labelFor(ev.name)).catch(() => {});
          }, workspace ?? undefined, { productsOwner, turn: productsTurn });
        }
      } catch (e: any) {
        if (e instanceof TgWebBusyError || e instanceof RelaySessionBusyError) {
          // Разговор занят ходом в веб-чате: сообщение уже сохранено, ход не
          // начинали и не списывали — говорим об этом и выходим (finally ниже
          // гасит таймеры статуса).
          await this.notifyWebBusy(cfg, msg.chat.id, statusMsgId, turnLang);
          statusMsgId = null;
          return;
        }
        // Не вылетаем тихо — пишем юзеру в статус и оставляем след в БД.
        await this.recordTurnFailure(cfg, msg.chat.id, statusMsgId, e, turnLang);
        statusMsgId = null; // не удалять в finally — оставляем как уведомление
        // Ход упал уже ПОСЛЕ того, как manage_product открыл карточку —
        // без этого вызова она осталась бы висеть в БД навсегда: следующий
        // ход того же пользователя заберёт её по своему turn, не по этому.
        await sendProductCards(msg.chat.id);
        throw e;
      }
```

Код стоит в `handleChatMessage(...): Promise<void>` (стр. 917), `statusMsgId` там объявлен через `let` (стр. 1124) — `return;` и `statusMsgId = null` допустимы; внешний `finally` метода гасит таймеры статуса.

- [ ] **Step 5: Разбор ответа**

Заменить:

```ts
      const { cleanText, markers } = this.extractOutgoingMarkers(reply.text);
```

и следующий за ним блок `const sandboxOutputs = workspace ? ... : [];` на:

```ts
      // Ответ релея: картинки, видео и метки веба — отдельно от текста, разметка
      // веба — в простой текст (tg-relay-reply.ts). Маркеры {{…}} и папку чата
      // смотрит только старый путь: у релея файлы хода приходят списком.
      const relayParts: RelayReplyParts | null = relayReply ? splitRelayReply(reply.text) : null;
      const { cleanText: legacyText, markers } = this.extractOutgoingMarkers(relayParts ? '' : reply.text);
      const cleanText = relayParts ? relayParts.text : legacyText;

      // Сканим рабочую папку — что Claude насоздавал В ЭТОМ ходе. Скрипты
      // (.py/.sh) в whitelist не входят, посылаем только итоговые файлы.
      const sandboxOutputs = !relayParts && workspace
        ? this.scanSandboxOutputs(workspace, turnStartedAt, new Set(attachments))
        : [];
```

Заменить:

```ts
      const textToSend = cleanText || (markers.length > 0 ? '' : '...');
```

на:

```ts
      const relayExtras = relayParts
        ? relayParts.images.length + relayParts.videoJobIds.length + relayReply!.files.length
        : 0;
      const textToSend = cleanText || (markers.length > 0 || relayExtras > 0 ? '' : '...');
```

- [ ] **Step 6: Доставка, списание, запись**

Сразу после `await this.deliverOutgoingMarkers(cfg, outMsg, markers, turnLang);`:

```ts
      if (relayReply && relayParts) await this.deliverRelayExtras(cfg, outMsg, relayParts, relayReply.files, turnLang);
```

Заменить:

```ts
      const tokensCharged = this.billing.tokensForTurn(reply.costUsd, voiceTtsCostUsd);
```

на:

```ts
      // Ход релея — стоимость хода по формуле веба (ChatService.runChannelTurn),
      // озвучка — как раньше, по курсу живых денег.
      const tokensCharged = relayReply
        ? this.billing.tokensForRelayTurn(relayReply.tokens, voiceTtsCostUsd)
        : this.billing.tokensForTurn(reply.costUsd, voiceTtsCostUsd);
```

Заменить:

```ts
      await this.router.persistAssistantReply(cfg, reply.text, contentType, tokensCharged);
```

на:

```ts
      // История бота — простым текстом и с именами файлов: бот помнит, что прислал.
      const historyText = relayParts ? relayHistoryText(relayParts, relayReply!.files) : reply.text;
      await this.router.persistAssistantReply(cfg, historyText, contentType, tokensCharged);
      // Личка — общий с вебом разговор: ответ и в ленту веб-чата (спека, 1а).
      // Сбой ленты не отменяет уже отправленный и оплаченный ответ.
      if (relayReply?.conversation) {
        await this.relayTurn!
          .recordConversationReply(cfg, relayReply.conversation.assistantId, reply.text, relayReply.files, tokensCharged)
          .catch((e: any) => this.logger.warn(`ответ лички не записан в ленту веба (config ${cfg.id}): ${e?.message}`));
      }
```

- [ ] **Step 7: Новые методы**

Рядом с `recordTurnFailure`:

```ts
  /**
   * Картинки, видео и файлы хода релея (спека 2026-12-25-tg-bot-via-relay,
   * раздел 2). Telegram по нашим адресам сам не ходит — файлы шлём байтами.
   * Файл больше предела Bot API — ссылкой на копию в хранилище. Любой сбой —
   * строкой в чат, а не тишиной.
   */
  private async deliverRelayExtras(
    cfg: TgBotConfigRow,
    msg: any,
    parts: RelayReplyParts,
    files: Array<{ name: string; url: string }>,
    lang: TgLang,
  ): Promise<void> {
    const replyOpts = msg.message_id ? { reply_to_message_id: msg.message_id } : {};
    for (const url of parts.images) {
      try {
        this.grammy.sendChatAction(msg.chat.id, 'upload_photo').catch(() => {});
        await this.sendPhotoFromUrl(msg.chat.id, url, replyOpts);
      } catch (e: any) {
        this.logger.warn(`relay image send failed in chat ${msg.chat.id}: ${e?.message}`);
      }
    }
    for (const jobId of parts.videoJobIds) {
      try {
        // Задание завёл инструмент релея (generate_video) — доставит ролик
        // TgVideoDispatchService, как у маркера {{video}} старого пути.
        await this.pg.query(
          `INSERT INTO tg_bot_video_jobs (job_id, tg_chat_id, tg_reply_to_message_id, config_id)
           VALUES ($1, $2, $3, $4) ON CONFLICT (job_id) DO NOTHING`,
          [jobId, msg.chat.id, msg.message_id ?? null, cfg.id],
        );
        await this.grammy.sendMessage(msg.chat.id, tgText(lang, 'video_queued'), replyOpts);
      } catch (e: any) {
        this.logger.warn(`relay video job ${jobId} not queued in chat ${msg.chat.id}: ${e?.message}`);
      }
    }
    for (const f of files) {
      const name = f.name || 'file';
      try {
        this.grammy.sendChatAction(msg.chat.id, 'upload_document').catch(() => {});
        const media = await fetchMediaBytes(f.url, { maxBytes: TgBotService.TELEGRAM_DOCUMENT_MAX_BYTES, timeoutMs: 60_000 });
        await this.grammy.sendDocument(msg.chat.id, media.data, name, replyOpts);
      } catch (e: any) {
        this.logger.warn(`relay file ${name} send failed in chat ${msg.chat.id}: ${e?.message}`);
        const text = e?.code === 'ERR_TOO_LARGE' ? `${name}: ${f.url}` : tgText(lang, 'relay_file_failed', { name });
        await this.grammy.sendMessage(msg.chat.id, text, {}).catch(() => {});
      }
    }
  }

  /**
   * Ход не начинали и не списывали: личка занята ходом в веб-чате
   * (TgWebBusyError, RelaySessionBusyError общей сессии) или сессия группы
   * ещё занята прошлым ходом (RelaySessionBusyError). Объясняем в статусе —
   * личке про веб-чат, группе обычное «минутку» — и оставляем строку в
   * истории: детектор молчания (monitoring/TgHealthService) закрывает чат по
   * любой строке бота.
   */
  private async notifyWebBusy(cfg: TgBotConfigRow, chatId: number, statusMsgId: number | null, lang: TgLang): Promise<void> {
    const text = tgText(lang, isPrivateConfig(cfg) ? 'relay_web_busy' : 'busy');
    try {
      if (statusMsgId) await this.grammy.editMessageText(chatId, statusMsgId, text);
      else await this.grammy.sendMessage(chatId, text);
    } catch (e: any) {
      this.logger.warn(`web-busy notice failed in chat ${chatId}: ${e?.message}`);
    }
    try {
      await this.router.persistTurnFailure(cfg, 'relay: разговор занят ходом в веб-чате');
    } catch (e: any) {
      this.logger.warn(`web-busy persist failed in chat ${chatId}: ${e?.message}`);
    }
  }
```

`allowHttp` в `fetchMediaBytes` не передаём: файлы хода всегда https (хранилище или релей). Превышение `maxBytes` бросает ошибку с `code === 'ERR_TOO_LARGE'` (`src/common/net/safe-fetch.ts:402`, `own-media.ts:131`) — по нему и уходит ссылка вместо файла.

- [ ] **Step 8: Зелёный прогон всех спеков бота и коммит, tsc**

```bash
git add src/tg-bot/tg-bot.service.ts
git commit -q -m "feat(tg-bot): ход через релей — выбор пути, доставка, списание, лента лички

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/'
```

Expected: PASS всех `src/tg-bot` (live-спеки без базы — skipped). Особое внимание — прежние `tg-bot.products-tool.spec.ts`, `tg-bot.deliver-reply.spec.ts`, `tg-bot.file-photo.spec.ts`: они собирают сервис без `relayTurn` и обязаны идти старым путём. Дельта tsc — пусто.

---

### Task 17: Модуль и миграция при старте

**Files:**
- Modify: `src/tg-bot/tg-bot.module.ts`
- Modify: `src/tg-bot/tg-bot.service.ts` (`onModuleInit`)
- Test: `src/tg-bot/tg-bot.module.relay.spec.ts`

- [ ] **Step 1: Тест**

```ts
import * as fs from 'fs';
import * as path from 'path';

const mod = fs.readFileSync(path.join(__dirname, 'tg-bot.module.ts'), 'utf8');
const svc = fs.readFileSync(path.join(__dirname, 'tg-bot.service.ts'), 'utf8');

describe('модуль бота: ход через релей подключён', () => {
  it('ChatModule в imports, TgRelaySettings и TgRelayTurnService в providers', () => {
    expect(mod).toMatch(/imports:\s*\[[\s\S]*ChatModule[\s\S]*\]/);
    expect(mod).toMatch(/providers:\s*\[[\s\S]*TgRelaySettings[\s\S]*TgRelayTurnService[\s\S]*\]/);
  });
  it('миграция 005 при старте и предупреждение без relayTurn', () => {
    expect(svc).toMatch(/applyMigration\('005_tg_bot_settings\.sql'\)/);
    expect(svc).toMatch(/if \(!this\.relayTurn\)/);
  });
});
```

- [ ] **Step 2: Красный коммит и прогон**

```bash
git add src/tg-bot/tg-bot.module.relay.spec.ts
git commit -q -m "test(tg-bot): модуль подключает ход через релей (красный)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-bot\.module\.relay'
```

Expected: FAIL.

- [ ] **Step 3: Модуль**

`src/tg-bot/tg-bot.module.ts`:

```ts
import { ChatModule } from '../chat/chat.module';
import { TgRelaySettings } from './tg-relay-settings';
import { TgRelayTurnService } from './tg-relay-turn.service';
```

В `imports` после `ProductsModule,`:

```ts
    // Ход через релей (спека 2026-12-25-tg-bot-via-relay): ChatService —
    // runChannelTurn, buildUploadHandoff, лента. Кольца нет: chat ничего не
    // импортирует отсюда.
    ChatModule,
```

В `providers` после `TgAccountDeletionAdapter,`:

```ts
    TgRelaySettings, TgRelayTurnService,
```

- [ ] **Step 4: `onModuleInit`**

`src/tg-bot/tg-bot.service.ts`, после `await this.applyMigration('004_tg_bot_answer_watch.sql');`:

```ts
    await this.applyMigration('005_tg_bot_settings.sql');
    if (!this.relayTurn) {
      this.logger.warn('ход через релей: TgRelayTurnService не подставлен — бот работает только старым путём');
    }
```

- [ ] **Step 5: Сборка и запуск модуля на ноде**

```bash
git add src/tg-bot/tg-bot.module.ts src/tg-bot/tg-bot.service.ts
git commit -q -m "feat(tg-bot): модуль подключает ход через релей, миграция 005 при старте

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
tnode 'src/tg-bot/tg-bot\.module\.relay'
ssh dv@85.192.61.231 'cd ~/ci/tg-relay && source ~/.nvm/nvm.sh && npm run build 2>&1 | tail -5'
```

Expected: PASS; `npm run build` без ошибок. Кольцо модулей Nest увидит только при запуске — проверка в задаче 21 (журнал pm2 на стенде: нет `Nest can't resolve dependencies` и `circular dependency`). Если кольцо всё-таки есть — `forwardRef(() => ChatModule)` в imports и `@Inject(forwardRef(() => ChatService))` у параметра `chat` в `TgRelayTurnService`.

---

### Task 18: Фронт — пометка «из Telegram» в ленте

Спека, раздел 1а «Фронт». Репозиторий `~/Downloads/spirits_front`. Опрос ленты и первая загрузка уже переносят все поля сообщения (`...m`), нужно только поле в типе и пометка.

**Files:**
- Create: `src/components/chat/ChannelBadge.tsx`
- Modify: `src/components/chat/ChatInterface.tsx` (`interface Message` ~стр. 86; подвал сообщения ~стр. 3476)
- Modify: `src/i18n/locales/{ru,en,es,de,fr,pt,zh}.json` (`chat.from_telegram`)
- Test: `src/components/chat/ChannelBadge.test.tsx`, `src/components/chat/channelBadgeWiring.test.ts`

- [ ] **Step 1: Рабочая копия фронта**

```bash
cd ~/Downloads/spirits_front && git fetch -q origin && git worktree add -q -b feat/tg-bot-via-relay .worktrees/tg-bot-via-relay origin/main && cd .worktrees/tg-bot-via-relay && git log -1 --format=%h
```

Дальше пути фронта — относительно этой копии.

- [ ] **Step 2: Тесты**

`src/components/chat/ChannelBadge.test.tsx`:

```tsx
// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { mount, visibleText } from '../../test/dom';
import { ChannelBadge } from './ChannelBadge';

vi.mock('react-i18next', async () => {
  const { tRu } = await import('../../test/dom');
  return { useTranslation: () => ({ t: tRu }) };
});

describe('пометка канала сообщения', () => {
  it('из Telegram — «из Telegram»', () => {
    const { container } = mount(<ChannelBadge channel="telegram" />);
    expect(visibleText(container)).toBe('из Telegram');
  });
  it('веб — ничего', () => {
    const { container } = mount(<ChannelBadge />);
    expect(visibleText(container)).toBe('');
  });
});
```

`src/components/chat/channelBadgeWiring.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const src = readFileSync(join(__dirname, 'ChatInterface.tsx'), 'utf8');
const locales = ['ru', 'en', 'es', 'de', 'fr', 'pt', 'zh'];

describe('пометка «из Telegram» подключена', () => {
  it('в типе сообщения есть channel, подвал рисует ChannelBadge', () => {
    expect(src).toMatch(/channel\?: 'telegram';/);
    expect(src).toMatch(/<ChannelBadge channel=\{message\.channel\} \/>/);
  });
  it.each(locales)('%s: ключ chat.from_telegram есть', (l) => {
    const json = JSON.parse(readFileSync(join(__dirname, '../../i18n/locales', `${l}.json`), 'utf8'));
    expect(typeof json.chat.from_telegram).toBe('string');
    expect(json.chat.from_telegram).toMatch(/Telegram/);
  });
});
```

- [ ] **Step 3: Красный прогон (точечный vitest на маке допустим)**

```bash
./node_modules/.bin/vitest run src/components/chat/ChannelBadge.test.tsx src/components/chat/channelBadgeWiring.test.ts
```

Если `node_modules` в копии нет — `pnpm install` упрётся в `ERR_PNPM_IGNORED_BUILDS`; тогда гонять на ноде: `ssh dv@85.192.61.231 'cd ~/ci/spirits_front && git fetch -q origin && git checkout -q --detach <sha> && source ~/.nvm/nvm.sh && pnpm install --silent && pnpm vitest run src/components/chat/ChannelBadge.test.tsx src/components/chat/channelBadgeWiring.test.ts'` (sha — после красного коммита и `git push -q origin HEAD:feat/tg-bot-via-relay`).

Expected: FAIL.

- [ ] **Step 4: Компонент**

`src/components/chat/ChannelBadge.tsx`:

```tsx
import { useTranslation } from 'react-i18next';

/**
 * Пометка сообщения, пришедшего не из веб-чата. Личка с Telegram-ботом — тот
 * же разговор, что и веб-чат (spirits_back, спека 2026-12-25-tg-bot-via-relay,
 * раздел 1а): лента одна, а откуда сообщение — видно здесь.
 */
export function ChannelBadge({ channel }: { channel?: string }) {
  const { t } = useTranslation();
  if (channel !== 'telegram') return null;
  return <span className="text-gray-400">{t('chat.from_telegram')}</span>;
}
```

- [ ] **Step 5: Тип и подвал**

`src/components/chat/ChatInterface.tsx`:

```ts
import { ChannelBadge } from './ChannelBadge';
```

В `interface Message` после `activity?: ActivitySummary;`:

```ts
  /** Канал строки ленты: 'telegram' — из лички с ботом (тот же разговор). Нет — веб. */
  channel?: 'telegram';
```

В подвале сообщения, сразу после закрывающего `</span>` блока со временем и токенами:

```tsx
                <ChannelBadge channel={message.channel} />
```

- [ ] **Step 6: Локали**

В объект `chat` каждого файла:

| файл | значение |
|---|---|
| `ru.json` | `"from_telegram": "из Telegram"` |
| `en.json` | `"from_telegram": "from Telegram"` |
| `es.json` | `"from_telegram": "desde Telegram"` |
| `de.json` | `"from_telegram": "aus Telegram"` |
| `fr.json` | `"from_telegram": "depuis Telegram"` |
| `pt.json` | `"from_telegram": "do Telegram"` |
| `zh.json` | `"from_telegram": "来自 Telegram"` |

Писать JSON node-скриптом, не правкой с `\uXXXX`: инструмент записи раскодирует экранирование (см. память `feedback_write_tool_unicode_escapes`). После правки — `git diff --stat` и `xxd` строки `zh.json` на месте иероглифов.

- [ ] **Step 7: Зелёный прогон, проверки локалей, коммит**

```bash
./node_modules/.bin/vitest run src/components/chat/ChannelBadge.test.tsx src/components/chat/channelBadgeWiring.test.ts src/components/chat/historyMerge.test.ts
git add src/components/chat/ChannelBadge.tsx src/components/chat/ChannelBadge.test.tsx src/components/chat/channelBadgeWiring.test.ts src/components/chat/ChatInterface.tsx src/i18n/locales/*.json
git commit -q -m "feat(chat): пометка «из Telegram» у сообщений лички в ленте

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
git push -q -u origin feat/tg-bot-via-relay
```

Expected: PASS. Сборка фронта (`pnpm build`) — на ноде, в задаче 20.

---

### Task 19: Документация — переключатель и уточнение спеки

**Files:**
- Modify: `CLAUDE.md` (бэк; после раздела «Проба без входа»)
- Modify: `docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md` (раздел 6, абзац о переносе)

- [ ] **Step 1: CLAUDE.md бэка**

Добавить раздел:

```markdown
## Telegram-бот через релей

С 2026-12 ход Telegram-бота может идти через релей, как веб-чат: те же инструменты, файлы документами, личка с ботом — тот же разговор, что и веб-чат (спека `docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md`). Путь выбирает переключатель в базе, выката не нужно:

```sql
-- off — старый локальный путь; owner — через релей только ходы владельца в личке и в своей группе без посторонних; on — все
INSERT INTO tg_bot_settings (key, value) VALUES ('relay_mode', '"owner"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
```

Кэш режима — 30 секунд. Нет строки — `off`. Перенос старой лички в ленту веба — разово, при первом ходе лички через релей; отметка — `tg_bot_settings.private_legacy:<configId>`.
```

- [ ] **Step 2: Спека, раздел 6**

Заменить абзац:

```markdown
Перенос старой переписки лички (раздел 1а) запускается при первом включении режима,
отличного от `off`, и не повторяется.
```

на:

```markdown
Перенос старой переписки лички (раздел 1а) идёт при первом ходе этой лички через релей
(для лички это и есть первое включение режима) и не повторяется: ключ
`private_legacy:<configId>` занимается до вставки. Граница переноса — последний ответ
бота: реплики после него — хвост текущего хода, их пишет сам ход.
```

- [ ] **Step 3: Спека, раздел 1 — реализация через `runChannelTurn`**

В разделе 1 «Ход через релей» абзацы «Где» и «Чему доучить общий клиент» заменить на:

```markdown
**Где.** `TgRouterService.generateReply` остаётся старым путём (`relay_mode = off`). Новый
путь — `TgRelayTurnService` (`src/tg-bot/tg-relay-turn.service.ts`), сам ход — новый
публичный метод `ChatService.runChannelTurn`. Шлюз «отвечать ли» (`claude-haiku-4-5`)
остаётся локальным.

**Почему не `agentReply`.** Он сам собирает персону из таблицы `agents` (своих ассистентов
пользователя там нет, а промпт группы бот строит сам) и намеренно не ставит ход в учёт
кабинета (`activeTurns`) — фоновым ходам так и нужно, а личке, общей с вебом, нужно
обратное. `runChannelTurn` берёт те же кирпичи — `postRelayTurn`, учёт ходов,
`computeSdkCharge` от стоимости хода, `storeRelayLinks` — и принимает от вызывающего:
ключ сессии, промпт целиком, хвост, вложения (`files`), поля продуктов, инструментов
Linkeon (с каналом и правами) и Taler ID. Возвращает текст, файлы хода и стоимость хода.
```

- [ ] **Step 4: Коммит**

```bash
git add CLAUDE.md docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md
git commit -q -m "docs(tg-bot): переключатель relay_mode в CLAUDE.md, уточнение переноса лички в спеке

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>"
git push -q origin HEAD:feat/tg-bot-via-relay
```

---

### Task 20: Полная проверка перед выкатом

**Files:** нет изменений.

- [ ] **Step 1: Затронутые каталоги бэка**

```bash
tnode '(src/chat|src/mcp|src/tg-bot|src/admin|src/insights|src/retention|src/products)'
```

Expected: новые спеки зелёные; общее число упавших — не больше, чем тем же прогоном на `origin/main` (на `main` есть предсуществующие красные, мерить дельтой). Поймать `SIGTERM` от jest — сначала искать `Last few GCs` в полном журнале (память `project_back_jest_worker_heap_oom`), при нужде `NODE_OPTIONS=--max-old-space-size=5120`.

- [ ] **Step 2: Обе половины гейта smoke и сборка**

```bash
ssh dv@85.192.61.231 'cd ~/ci/tg-relay && source ~/.nvm/nvm.sh && npm run build 2>&1 | tail -3 && (cd tests && npx jest unit/ --silent --maxWorkers=2 2>&1 | tail -6) && npx jest src/ --silent --maxWorkers=2 --testPathIgnorePatterns=/node_modules/ 2>&1 | tail -8'
```

Expected: сборка без ошибок; `tests/unit` (грузит свежий `dist/`) и `src/` — без новых падений против `origin/main`.

- [ ] **Step 3: tsc дельтой**

Команда из задачи 0, шаг 4. Expected: пусто.

- [ ] **Step 4: Фронт на ноде**

```bash
ssh dv@85.192.61.231 'cd ~/ci/spirits_front && git fetch -q origin && git checkout -q --detach origin/feat/tg-bot-via-relay && source ~/.nvm/nvm.sh && pnpm install --silent && pnpm vitest run src/components/chat 2>&1 | tail -6 && pnpm build 2>&1 | tail -3'
```

Expected: PASS, сборка без ошибок.

- [ ] **Step 5: Ревью кода**

Запустить `superpowers:requesting-code-review` по обеим веткам; правки — отдельными коммитами с прогоном затронутых спеков.

---

### Task 21: Выкат и включение — только с OK владельца

Правила выката (CLAUDE.md, память `feedback_deploy_rules`): только `deploy.sh`, из `main`, свежие клоны; перед пушем в `main` — `pgrep -f deploy.sh` на маке и ноде (параллельные выкаты). Ничего из этой задачи не делать без явного «да» владельца.

- [ ] **Step 1: Слить ветки в main** (бэк и фронт), запушить `main` явной ссылкой (`git push origin feat/tg-bot-via-relay:main` после fast-forward-проверки — память `feedback_push_branch_not_head`).

- [ ] **Step 2: Выкат**

```bash
bash ~/Downloads/spirits_back/scripts/deploy.sh
```

Expected: ALL PHASES GREEN. Режим по умолчанию `off` — поведение бота не меняется.

- [ ] **Step 3: Проверка стенда и прода после выката**

На тестовом стенде и на проде: `pm2 logs linkeon-api --lines 200 --nostream | grep -E "tg-bot migration 005|chat migration|circular|can't resolve|ход через релей"` — миграции применены, предупреждения «TgRelayTurnService не подставлен» нет, колец модулей нет. В базе: колонка `custom_chat_history.channel` есть, таблица `tg_bot_settings` есть. Хеш бандла фронта на проде совпадает со сборкой (память `feedback_verify_deploys`).

- [ ] **Step 4: Режим `owner` на проде, проверка в личке владельца**

```sql
INSERT INTO tg_bot_settings (key, value) VALUES ('relay_mode', '"owner"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
```

Проверки (раздел 7 спеки), через 30+ секунд после переключения:
- в личке: «сделай таблицу расходов xlsx» → документ в чате, текст без разметки;
- «поправь таблицу: добавь столбец» → новая версия документом;
- «нарисуй обложку» → фото;
- идея, отправленная в личку, видна Роману в веб-чате с пометкой «из Telegram»; в вебе «внеси её в таблицу» — ассистент знает идею;
- старая переписка лички — в ленте веба; в первом ходе ассистент знает старые идеи;
- ход в вебе и сообщение в Telegram одновременно: Telegram показывает «Заканчиваю ответ в веб-чате», ответ в вебе не обрывается;
- списание хода в журнале `billing[tg:…]` и в `token_transactions` (подпись `tg-bot`).

- [ ] **Step 5: Режим `on`, проверка группы**

После «да» владельца — `relay_mode = '"on"'`. В группе со вторым аккаунтом: посторонний просит таблицу — получает файл; просит календарь — ассистент отвечает, что это только владельцу. Откат при любой проблеме — `relay_mode = '"off"'`, без выката.

---

### Task 22: Справка ассистентов — после `on`

Спека, «Вне этапа 1»; CLAUDE.md фронта, «Справка ассистентов». Делается после включения `on`, отдельным выкатом с OK владельца.

**Files:**
- Modify: `src/platform-kb/articles/studio-bots.ts:30,38`

- [ ] **Step 1: Текст статьи**

Строку про личку (стр. ~30):

```ts
- В личке тот же бот отвечает ассистентом, выбранным в аккаунте, и это тот же разговор, что в веб-чате: написанное в Telegram видно в веб-чате и наоборот; в Студии это карточка ${q('tgPrivate')}.
```

Строку в «Чего нельзя» (стр. ~38):

```ts
- Календарь, напоминания, регулярные сообщения и звонок в Telegram пока недоступны — они есть в веб-чате. Документы и таблицы файлами, расчёты кодом, картинки и видео бот делает так же, как веб-чат.
```

- [ ] **Step 2: Спеки справки и выкат**

```bash
tnode 'src/platform-kb'
```

Expected: PASS. Подписи кнопок не менялись — `sync-kb-labels.mjs` не нужен. Коммит, слияние в `main`, `deploy.sh` — с OK владельца.

---

## Дополнения по ходу исполнения

Задача 23 и дополнения к задачам, которые по ходу исполнения копились в карточках задач (`task-NN.md`), — дословно. Основной текст задач выше не менялся.

### Task 23: Видео хода — по метке хода, а не по владельцу и времени

Добавлено после ревью пачки 9–12. Спека, раздел 2 «Видео» и раздел 3 (посторонние). Делается ДО задачи 13: меняет токен инструментов и `runChannelTurn`, на которые опирается задача 14.

**Почему.** Сейчас `runChannelTurn` (задача 8, `src/chat/chat.service.ts`, запрос `SELECT id FROM video_jobs …` около стр. 3795) находит видео хода по `user_id` владельца и времени начала хода — как веб (стр. ~3183). Но ходы разных групп одного владельца, его веб-ход и форма видео пишут в `video_jobs` тот же `user_id`. При одновременных ходах ролик группы A уйдёт в группу B (кто первым вставит в `tg_bot_video_jobs` — `ON CONFLICT DO NOTHING`), ролик из веба — в группу с посторонними, а группа A увидит «видео в очереди» и ничего не получит. В режиме `owner` утечки нет (через релей — только чаты владельца без посторонних), в `on` — есть. Второе: упавший ход (например, `max_turns`) после `generate_video` — ролик оплачен при создании задания и рендерится, но `runChannelTurn` у упавшего хода видео не ищет, и в Telegram оно не придёт.

**Решение.** Метка хода (uuid) едет в подписи токена инструментов Linkeon (как `turn` у токена продуктов, `src/products/product-tool.token.ts`); `generate_video` записывает её в новую колонку `video_jobs.chat_turn_id`; `runChannelTurn` ищет видео по этой колонке — и у успешного, и у упавшего хода. Веб не меняется: в его токене метки нет, колонка `NULL`, веб ищет как раньше.

**Files:**
- Modify: `src/mcp/linkeon-tool.token.ts` — необязательная claim `turn` (uuid, формат как `TURN_RE` у продуктов); `verify` отдаёт `turn: string | null`.
- Modify: `src/chat/linkeon-relay-fields.ts` — `opts.turn` уходит в токен (тип `LinkeonToolTokenOpts` уже принимается).
- Modify: `src/mcp/mcp.controller.ts` — `callTool` передаёт `{ turn: claims.turn }` четвёртым аргументом в `executeTool`.
- Modify: `src/chat/chat-tools.ts` — `executeTool(userId, name, input, ctx: { turn?: string | null } = {})`; `generate_video` зовёт `this.video.createJob(userId, dto, { chatTurnId: ctx.turn ?? null })`. Остальные инструменты ctx не трогают.
- Modify: `src/video/video.service.ts` — `createJob(userId, dto, opts: { chatTurnId?: string | null } = {})` (~стр. 302) → `createVeoJob(..., opts)` → `chat_turn_id` в INSERT в `video_jobs` (~стр. 1260). Прочие вызовы `createJob` — без третьего аргумента, НЕ трогать: форма `video.controller.ts:31`, перезапуск поддержки `support.service.ts:992`, старый путь бота `tg-bot.service.ts:2053`. `support.service.ts` имеет свой приватный `executeTool` — он не тот, что в `chat-tools.ts`, не трогать.
- Create: `src/video/migrations/005_video_jobs_chat_turn.sql`. Применяется тем же механизмом, что 002–004: в `VideoService.onModuleInit` (`src/video/video.service.ts` ~стр. 630) — ещё один цикл по двум кандидатам пути (`__dirname/migrations/…` и `../../src/video/migrations/…`), после 004, до запуска поллера; сбой — `logger.error`, старт не роняет (как у соседей). Таблица живая → форма как у `src/chat/migrations/001_custom_chat_history_channel.sql`: один `DO`, `pg_advisory_xact_lock(hashtext('video/005_video_jobs_chat_turn'))`, `set_config('lock_timeout', '5s', true)`, проверка колонки через `pg_attribute … 'video_jobs'::regclass`, `ALTER TABLE video_jobs ADD COLUMN IF NOT EXISTS chat_turn_id uuid`. Без индекса: ищем по `user_id` + `chat_turn_id`, а индекс `idx_video_jobs_user_created (user_id, created_at)` уже есть (001). Добавь `005` в список миграций `src/account-deletion/account-deletion.synthetic.pg.spec.ts` (~стр. 551), чтобы синтетика стояла на полной схеме.
- Modify: `src/chat/chat.service.ts` — `ChannelTurnParams.turnId?: string`; `runChannelTurn` ищет `SELECT id FROM video_jobs WHERE user_id = $1 AND chat_turn_id = $2 ORDER BY created_at` при заданном `turnId` — и для успешного, и для упавшего хода (до раннего возврата упавшего хода); без `turnId` — `videoJobIds: []` (поиск по времени убрать: он и был источником утечки). Сбой запроса — `[]` и warn, ход не роняет.
- Tests: по каждому файлу — рядом существующие спеки (`linkeon-tool.token.channel.spec.ts`, `mcp.controller.access.spec.ts`; для `generate_video` — новый `src/chat/chat-tools.video-turn.spec.ts` по образцу `chat-tools.upload-source.spec.ts`; для `createJob` — новый `src/video/video.chat-turn.spec.ts` по образцу `video.default-model.spec.ts`; `chat.service.channel-turn.spec.ts`; живой спек миграции `src/video/video-jobs-chat-turn.pg.spec.ts` по образцу `src/chat/chat-history-channel.pg.spec.ts` со своей схемой — в схеме сперва `001_video_jobs.sql`, потом `005`).

**Тесты (обязательные):**
1. Токен: `turn` при выпуске и разборе; кривой `turn` при выпуске — ошибка; токен без `turn` — `turn: null`; в подписи без `turn` поля нет (старый токен побайтно прежний).
2. `callTool` передаёт `turn` из токена в `executeTool`; без `turn` — `{ turn: null }`.
3. `generate_video` передаёт `chatTurnId` в `video.createJob`; без ctx — `null`.
4. `video.createJob` пишет `chat_turn_id` в INSERT (проверка SQL/параметров на моке pg); без opts — `null`.
5. Миграция: живой спек — колонка появляется, повторный старт проходит, за открытой записью — `lock timeout`.
6. `runChannelTurn`: с `turnId` — запрос по `chat_turn_id`, результат в `videoJobIds`; у упавшего хода — тоже; без `turnId` — `[]` и запроса к `video_jobs` нет.

**Для задачи 14 (дописать в её текст не нужно — контроллер учтёт):** `linkeonRelayFields(owner, sid, { channel: 'telegram', scope, turn: i.turn })` и `runChannelTurn({ …, turnId: i.turn })`; `i.turn` — тот же uuid хода, что у продуктов (`productsTurn` в `tg-bot.service.ts`).

**Для задачи 16:** упавший ход с видео — поставить видео в очередь доставки и сказать «видео в очереди» ДО сообщения о сбое (видео оплачено и придёт).

Прогон: `tnode.sh '(linkeon-tool\.token|mcp\.controller|chat-tools\.|video\.chat-turn|video-jobs-chat-turn|chat\.service\.channel-turn|chat-history-channel|account-deletion\.synthetic)'` → PASS (сверь с итоговыми именами спеков); `tnode.sh 'src/video/'` и `tnode.sh 'src/mcp/'` — без новых падений; `tnode.sh --tsc` → 0 новых. Коммиты по шагам, с красными тестами.

### К задаче 6

- [ ] **Дополнение после задачи 4: устаревший комментарий**

`src/mcp/products-mcp.controller.ts:~48` пишет, что внутри токена хода linkeon «только userId». С задачи 4 там ещё канал и права (`src/mcp/linkeon-tool.token.ts`, `LinkeonToolClaims`). Поправь фразу в том же коммите, что и `toolsFor`, — без изменения кода.

### К задаче 8

- [ ] **Дополнение после задачи 7: кодировка потока**

`chunk.toString()` на каждый кусок разрезает кириллический символ на границе куска — в ответе появится «�» (так сейчас и в трёх существующих местах, но Telegram-ответ — чистый текст, и это будет видно). В `runChannelTurn` до подписки на `data`: `resp.data.setEncoding('utf8')`, обработчик принимает уже строку: `resp.data.on('data', (chunk: string) => collector.feed(chunk))`. Тест в `chat.service.channel-turn.spec.ts`: поток отдаёт строку `data: {"type":"delta","text":"Привет"}\n` двумя `Buffer`-кусками, разрезанными посреди байтов буквы «и» (`Buffer.from(line)`, `subarray`), — текст хода `Привет` без «�». Для этого `sseStream`-помощник в тесте должен уметь пушить сырые `Buffer`.

- [ ] **Дополнение после ревью задачи 7: файлы хода — по индексу, не обратным разбором**

`storeRelayLinks` возвращает строки один к одному и в том же порядке, что получила. Обратный разбор через `parseLinkLine` теряет файлы со странными именами (имя придумывает модель): жадная `LINK_LINE_RE` для имени `x](y.txt` возьмёт `url: 'y.txt'`, а имя с `\n` даст `null`, и `.filter` молча выбросит файл. Вместо `stored.map(parseLinkLine).filter(...)`:

```ts
        const lines = outputFileLines(collector.outputFiles, AGENT_URL);
        const stored = await this.storeRelayLinks(lines, AGENT_URL, { userId: p.userId });
        const relayBase = relayFilesPrefix(AGENT_URL).slice(0, -'/files/'.length);
        files = collector.outputFiles.map((f, i) => {
          const prefix = `[Скачать ${f.name}](`;
          const line = stored[i] ?? lines[i];
          // Строку сменила копия в хранилище — адрес из неё; иначе — адрес релея.
          const url = line !== lines[i] && line.startsWith(prefix) && line.endsWith(')')
            ? line.slice(prefix.length, -1)
            : `${relayBase}${f.url}`;
          return { name: f.name, url };
        });
```

(`relayFilesPrefix` — из `src/chat/chat-files/file-meta.ts`, проверь имя и импорт; так же собирает адрес `outputFileLines`.) Тест: файл с именем `x](y.txt` и файл с именем `a\nb.txt` — оба в `files`, с адресом релея. `parseLinkLine` после этого может остаться неиспользуемым — тогда удали его вместе со спеком `relay-links.parse.spec.ts` в том же коммите, если больше никто не зовёт (`git grep parseLinkLine`). Импорт `parseLinkLine` из плана задачи 8 при этом не нужен.

`onTool` с задачи 7 получает `(tool, input?)` — тип `ChannelTurnParams.onTool` сделай таким же.

### К задаче 10

- [ ] **Дополнение после ревью задачи 7: курсив через подчёркивания в служебных репликах**

Служебные реплики релея (`notice`) приходят с разметкой `_(…)_` — например `_(Ответила запасная модель.)_`. В простом тексте Telegram подчёркивания останутся видны. Подчёркивания внутри слов (имена файлов `my_plan_v2.xlsx`) трогать нельзя. В `markdownToTelegramText` добавь правило: курсив `_текст_`, у которого открывающее подчёркивание стоит в начале строки или после пробела, а закрывающее — в конце строки, перед пробелом или знаком препинания, — без подчёркиваний:

```ts
    line = line.replace(/(^|\s)_([^_\n]+?)_(?=$|\s|[.,!?:;)])/g, '$1$2');
```

Тесты: `_(Ответила запасная модель.)_` → `(Ответила запасная модель.)`; `файл my_plan_v2.xlsx` — без изменений; `пример: _важно_, дальше` → `пример: важно, дальше`.

### К задаче 14

- [ ] **Дополнение после ревью задачи 2: пустую реплику в ленту не писать**

`tail` (реплики после последнего ответа бота) может оказаться пустым — например, если сообщение не сохранилось или все реплики уже отвечены. `saveChannelRow` пустую строку пропустит (`text NOT NULL` её допускает), и в веб-ленте появится пустой «пузырь». В `privateTurn` запись реплики человека — только при непустом `tail`:

```ts
    if (tail.trim()) {
      await this.chat.saveChannelRow(owner, assistantId, 'human', tail, 'telegram')
        .catch((e: any) => this.logger.warn(`реплика лички не записана в ленту (config ${i.cfg.id}): ${e?.message}`));
    }
```

и тест в `tg-relay-turn.service.spec.ts`: при `pendingTail` → `''` `saveChannelRow` с ролью `'human'` не вызывается.

- [ ] **Дополнения после ревью задачи 6**

1. **Токены — после ожидания.** С задачи 6 срок токенов, уходящих на релей, — 30 минут (`productsRelayFields` передаёт `ttlSeconds`, токен linkeon — 30 минут для обоих каналов). Личка может ждать конца веб-хода до 30 минут (`WEB_WAIT_MS`), поэтому `productsRelayFields(...)` и `linkeonRelayFields(...)` выпускать ПОСЛЕ `waitConversationIdle`, а не в начале `generate()`. Для группы — как есть: она не ждёт. Перенеси вычисление `products` из `generate()` в `privateTurn` (после ожидания) и в `groupTurn`. Тест: в личке `productsRelayFields`/выпуск токена происходит после ожидания. Проверить порядком вызовов моков или тем, что `exp` токена отсчитывается от момента после ожидания (можно подменой `Date.now`).

2. **Постороннему — честно, чего нет.** Релей дописывает свою подсказку о продуктах и файлах владельца и при токене help (`relay-agent/server.mjs:~713`). Модели в группе с посторонними обещаны `manage_product`/`find_files`, которых точка не покажет. В тело хода (`buildGroupTurnMessage`, задача 13 — если она уже сделана, добавь параметр здесь), когда `personal === false`, добавь строку: «В этом ходе нет продуктов, файлов и заметок владельца, его календаря и регулярных сообщений: пишет не владелец или в чате есть посторонние. Об этом не упоминай, если не спросят; на просьбы о них отвечай, что это доступно только владельцу». Для лички с пересланным сообщением (`personal === false`) — то же, одной строкой в теле хода. Тесты: строка есть при `personal: false` и отсутствует при `true`.

3. **Имена вложений.** Файлы из чата уходят в папку хода на релее. Файл с именем `CLAUDE.md` (или `.claude…`, `AGENTS.md`) от постороннего Claude CLI может принять за инструкции проекта. В `readRelayFiles` (`src/tg-bot/tg-relay-files.ts`): если имя (без учёта регистра) — `claude.md`, `agents.md` или начинается с `.`, отправлять под именем `upload-<имя>` (без ведущей точки). Тест: `CLAUDE.md` → `upload-CLAUDE.md`, `.env` → `upload-env`, `report.pdf` — без изменений.

- [ ] **Дополнение после ревью задачи 8: проверка согласия — последней**

С задачи 8 `ChannelTurnParams.provider` — выбор модели вызывающим. В `privateTurn` порядок такой: `waitConversationIdle` → перенос и блок «до объединения» → `pendingTail` → `const route = await resolveAnswerProvider(false, owner, <llmProvider>)` (импорт из `src/chat/answer-provider.ts`; `UserLlmProviderService` — посмотри, как его получает `ChatService`/роутер, и внедри в `TgRelayTurnService` @Optional, как в роутере) → `talerid = i.personal ? await this.chat.taleridAgentFields(owner) : null` → `products`/`linkeon` токены → и ТОЛЬКО ПОСЛЕДНИМ await перед `runChannelTurn` — `handoff = await this.chat.finalizeUploadHandoffForDispatch(owner, handoff)`; в `runChannelTurn` передать `provider: route.provider`. Иначе отзыв согласия на профиль в окне между проверкой и отправкой унёс бы блоки профиля на релей. Тест: порядок вызовов моков — `finalizeUploadHandoffForDispatch` вызван после `taleridAgentFields` и сразу перед `runChannelTurn`; в `runChannelTurn` передан `provider`. Для группы `provider` не передаём (проверки согласия там нет, `runChannelTurn` выберет сам).

- [ ] **Дополнение после ревью пачки 9–12: сбои отметок переноса не должны стоить ответа**

`TgRelaySettings.getJson/setJson` бросают при сбое базы. `markBriefDelivered` вызывается уже после успешного платного хода — сбой там не должен выбросить готовый ответ: оберни вызов в `.catch((e) => this.logger.warn(...))`. `legacyBrief` при сбое чтения возвращает `''` (ход идёт без блока, а не падает). `claim` и вставка переноса до хода могут бросать — их ловит существующий try/catch в `migrateLegacyPrivate`. Отметка `migrating` после падения процесса остаётся навсегда — принято, перенос не повторяется. Тесты: `setJson` бросает в `markBriefDelivered` → `generate` всё равно возвращает ответ; `getJson` бросает в `legacyBrief` → ход идёт без блока.

- [ ] **Дополнение после ревью пачки 9–12: видео**

С правки задачи 8 `ChannelTurnResult.videoJobIds` — задания на видео, созданные за ход (как в вебе, запросом к `video_jobs`), а `RelayReplyParts.videoJobIds` больше нет. `TgRelayTurnOutput` получает поле `videoJobIds: string[]` из `r.videoJobIds` (личка и группа); задача 16 доставляет видео по нему, а не по меткам из текста.

- [ ] **Дополнение после задачи 23: метка хода для видео**

`linkeonRelayFields(owner, sid, { channel: 'telegram', scope, turn: i.turn })` (личка и группа). `i.turn` — тот же uuid хода, что у продуктов. `runChannelTurn` берёт метку хода из подписанного токена linkeon (поля `turnId` в его параметрах нет — после ревью задачи 23 источник один). Без метки в токене видео хода не найдётся (`videoJobIds: []`). Тест: в токене linkeon (`verifyLinkeonToolToken`) `turn === i.turn` — и в личке, и в группе.

- [ ] **Дополнение после задачи 13: имена методов роутера и отметка хвоста**

Задача 13 переименовала метод роутера `relayHistoryText(cfg)` → `relayColdHistory(cfg, { upToId? })` (чтобы не путать с функцией `relayHistoryText` из `tg-relay-reply.ts`) — в коде и в моке спека (`relayColdHistory: jest.fn(...)`). `pendingTail(cfg, { names, afterId? })` теперь возвращает `{ text, lastId }`, а не строку.

Отметка хвоста — чтобы реплики, пришедшие, пока шёл прошлый ход («минутку»), не терялись для продолженной сессии релея (они записаны раньше ответа бота, и срез «после последнего ответа» их отбрасывал):
- ключ `tg_bot_settings`: `relay_tail:<cfg.id>` → `{ lastId: string }` через `settings.getJson` / `settings.setJson`;
- перед ходом: `const mark = (await this.settings.getJson<{ lastId: string }>(\`relay_tail:${i.cfg.id}\`))?.lastId ?? null`; `router.pendingTail(i.cfg, { names, afterId: mark })`; группа: `router.relayColdHistory(i.cfg, { upToId: mark })`;
- после хода — только если `!r.failed` и `tail.lastId` — `settings.setJson(\`relay_tail:${i.cfg.id}\`, { lastId: tail.lastId })`; сбой записи — warn, ход не роняет. Упавший ход отметку не двигает: следующий перечитает реплики.
- Личка: та же отметка (хвост лички — `names: false`); в ленту веба (`saveChannelRow(... 'human', tail.text ...)`) пишется `tail.text`.
- Пустой `tail.text` (например, сообщение только с вложением без подписи) — ход идёт как обычно, реплику в ленту не писать (дополнение после ревью задачи 2 выше), отметку не трогать (`lastId` — null).
- Тесты: отметка читается и передаётся в `pendingTail`/`relayColdHistory`; после успешного хода записана `lastId`; после упавшего — не записана; сбой `setJson` не роняет ход.

### К задаче 15

- [ ] **Дополнение: срок токенов инструментов хода Telegram — не короче потолка хода**

Ход Telegram через релей идёт до `CHANNEL_TURN_DEADLINE_MS` = 40 минут (`src/chat/chat.service.ts:~454`, законные юридические ходы — 20–25 минут), а токены инструментов этого хода живут 30: токен Linkeon (`src/mcp/linkeon-tool.token.ts`, `TTL_SECONDS = 30 * 60`) и токен продуктов (`src/chat/products-relay-fields.ts` передаёт `ttlSeconds` 30 мин для канала telegram). Ход длиннее получаса в конце теряет инструменты.

- `linkeon-tool.token.ts`: срок для `channel: 'telegram'` — `CHANNEL_TURN_DEADLINE_MS / 1000 + 5 * 60` (45 мин); для веба — прежние 30 мин, токен веба побайтно прежний (есть тест «токен без метки побайтно прежний» — должен остаться зелёным). Импорт константы из `chat.service.ts` в `mcp/` даст цикл — вынеси `CHANNEL_TURN_DEADLINE_MS` в `src/common/relay-budget.ts` (рядом с `RELAY_TURN_BUDGET_MS`) и реэкспортируй/импортируй оттуда в `chat.service.ts`, имя и значение прежние.
- `products-relay-fields.ts`: для канала telegram `ttlSeconds` — тот же расчёт (не больше потолка, который уже ставит `product-tool.token.ts` для канала — проверь `Math.min(ttl, ttlSeconds)`: если потолок канала telegram там 30 мин, подними его до того же значения).
- Тесты: срок токена Linkeon telegram ≥ потолка хода (через `jwt.decode` → `exp - iat`), веба — 30 мин; срок токена продуктов telegram ≥ потолка хода; связь констант — тестом, а не комментарием.

### К задаче 16

- [ ] **Замечание после ревью задачи 3 (для ревьюера задачи 16)**

В ленту веба (`custom_chat_history`, `channel='telegram'`) из лички пишутся только реплика человека и настоящий ответ ассистента. Служебные строки — ожидание веб-хода, «не получилось», «минутку» — туда не пишутся: воронка `src/monitoring/product/funnel.service.ts` (шаг «ответ») считает любые строки `ai`. Проверить, что встройка задачи 16 это соблюдает.

- [ ] **Замечание после ревью задачи 7: статус — только по имени инструмента**

`onTool` с задачи 7 получает и `input` — сырые аргументы инструмента (команды Bash, пути в папке хода). В статус Telegram их НЕ выводить, особенно в группе: подпись строится только по имени (`TgBotService.toolStatusLabel(tool, lang)`), второй аргумент колбэка игнорируется.

- [ ] **Замечание после ревью пачки 9–12: видео — из результата хода**

`RelayReplyParts.videoJobIds` удалено (метки из текста не доверенные: модель копирует их из общей истории). Видео ставить в очередь по `relayReply.videoJobIds` (`TgRelayTurnOutput`, из `ChannelTurnResult.videoJobIds`). `deliverRelayExtras` получает список id отдельным параметром; `relayExtras` в `textToSend` считает `relayReply.videoJobIds.length`. Тесты задачи 16 поправь соответственно.

- [ ] **Дополнение после задачи 23: видео упавшего хода**

`runChannelTurn` с задачи 23 возвращает `videoJobIds` и у упавшего хода (видео оплачено при создании задания и рендерится). В ветке `relayReply.failed` до `throw` (то есть до `recordTurnFailure`): если `relayReply.videoJobIds.length > 0` — поставить их в `tg_bot_video_jobs` и отправить «видео в очереди», как в `deliverRelayExtras`. Тест: упавший ход с одним видео — строка в `tg_bot_video_jobs` и сообщение `video_queued` есть, затем сообщение о сбое.

- [ ] **Дополнение после ревью задачи 23: видео при обрыве хода**

Если ход через релей бросил исключение (обрыв потока до `done`, сетевой сбой, `RelayDrainingError` после старта) — `runChannelTurn` видео не ищет, а `generate_video` уже мог создать оплаченное задание. В `catch` хода через релей (до `recordTurnFailure` и сообщения о сбое): `const ids = await this.chat.videoJobsForTurn(cfg.owner_user_id, turn)`; если не пусто — поставить в `tg_bot_video_jobs` и отправить `video_queued`, как в ветке `relayReply.failed`. Для `TgWebBusyError` (ход не начинался) не звать. Тест: `relay.generate` бросает `Error('stream aborted')`, `videoJobsForTurn` отдаёт `['v1']` → строка в `tg_bot_video_jobs` и `video_queued` до сообщения о сбое; при `TgWebBusyError` `videoJobsForTurn` не вызван.

- [ ] **Дополнение после ревью задачи 13: старый путь стирает отметку хвоста**

Ход через релей хранит отметку хвоста в `tg_bot_settings` под ключом `relay_tail:<cfg.id>` (задача 14): следующий ход берёт реплики людей с `id` больше отметки. Если между ходами через релей ответил старый путь (рубильник `off`, чат с посторонними в режиме `owner`, откат), отметка устаревает — релей получил бы уже отвеченные реплики. Поэтому: когда `handleChatMessage` пошёл старым путём и ответ доставлен — стереть отметку конфига: `await this.relayTurn.clearTailMark(cfg)` (публичный метод `TgRelayTurnService` из задачи 14; сам не бросает). Звать только при режиме не `off` (`relay_mode` уже прочитан для выбора пути — переиспользуй значение, не читай заново): в `off` отметок нет, а чтение на каждое сообщение лишнее. Сам метод условный — без отметки ничего не пишет. Если `relayTurn` не внедрён (старые спеки собирают сервис без него) — пропустить. Следующий ход через релей без отметки берёт реплики после последнего ответа бота. Тест: режим `owner`, старый путь ответил → `relayTurn.clearTailMark(cfg)` вызван; режим `off` → не вызван; ход через релей — не вызван этим кодом.

- [ ] **Дополнение после задачи 17: параметр конструктора уже есть**

Задача 17 уже добавила в конструктор `TgBotService` последний параметр `@Optional() private readonly relayTurn?: TgRelayTurnService` и импорт `TgRelayTurnService` (нужен был для предупреждения в `onModuleInit`). В шаге 3 этой задачи параметр НЕ добавлять повторно — только расширить импорт (`TgWebBusyError` и что ещё нужно из `./tg-relay-turn.service`). tsc: 9 строк против базы — это ошибки базы origin/main («спеки передают 12 аргументов»), у которых после нового параметра сменился текст «13-18» → «13-19»; новых сверх них быть не должно.

### К задаче 19

- [ ] **Дополнение после задач 13, 14, 23: что ещё записать**

В раздел CLAUDE.md «Telegram-бот через релей» (после абзаца о переносе лички) — коротко, по строке на пункт:
- Видео хода находится по метке хода: `video_jobs.chat_turn_id` (миграция `src/video/migrations/005_video_jobs_chat_turn.sql`, применяется в `VideoService.onModuleInit`); метка едет в подписанном токене инструментов Linkeon (claim `turn`). Веб метки не ставит и ищет видео по времени.
- Хвост хода — реплики людей после отметки `tg_bot_settings.relay_tail:<configId>` (`{ lastId }` — `tg_bot_messages.id`); отметку двигает только успешный ход через релей, старый путь её стирает.
- Поля Taler ID — в любом ходе с личными инструментами (личка и группа, где владелец один).

В спеку, раздел 2 «Видео» — абзац о метке хода (то же, что первый пункт выше) вместо «как в вебе, по времени», если там так написано.

### К задаче 20

- [ ] **Дополнение: остатки в спеке**

В спеке `docs/superpowers/specs/2026-12-25-tg-bot-via-relay-design.md` остались упоминания «общего клиента» (подход через `agentReply`, от которого отказались): раздел 4 (~стр. 188, «`charge` от общего клиента») и раздел 5 (~стр. 197). Заменить на `runChannelTurn` (ход идёт через него, см. раздел 1). Отдельным docs-коммитом. Сверить, что CLAUDE.md про `clearTailMark` и `relay_mode` к этому моменту правдив (задача 16 их подключила).

### К задаче 21

- [ ] **Дополнение после ревью задачи 3: статистика по новой колонке**

Сразу после выката (шаг 2), до включения `owner`, на проде и на стенде один раз:

```sql
ANALYZE custom_chat_history (channel);
```

Пока статистики по `channel` нет, планировщик оценивает `channel IS NULL` примерно в 0,5% строк и занижает веб-строки в сводках в разы — планы `getUserActivity`, retention и insights могут стать хуже. Автоанализ догонит сам, но не сразу.

- [ ] **Дополнение после ревью задачи 4: порядок отката кода**

Код до этой ветки не знает поля `scope` в токене инструментов и прочитает токен `guest` как полный. Ход Telegram через релей живёт до 28 минут (`CHANNEL_TURN_DEADLINE_MS`), его токен — 33 минуты (`CHANNEL_TOOL_TOKEN_TTL_SECONDS`). Поэтому откат КОДА (не режима) — только так: сначала `relay_mode = '"off"'`, дождаться, пока на релее стихнут ходы Telegram (журнал `billing[tg:` перестал появляться; не меньше 10 минут после последнего), и только потом откатывать бэк. Обычный откат — переключатель `off`, код при этом не трогается.

- [ ] **Дополнение после финального ревью: миграция `chat/001` — до выката, вручную**

`ChatHistoryChannelSchema` применяет `src/chat/migrations/001_custom_chat_history_channel.sql` при каждом старте API, и сбой не глотается. `ALTER TABLE custom_chat_history` на горячей таблице с `lock_timeout 5s` может не взять блокировку — API не поднимется, pm2 будет его перезапускать, а выкат покраснеет на health и smoke. Поэтому до шага 2, на стенде и на проде, прогнать файл вручную (из рабочей копии ветки: на сервере его ещё нет). Файл идемпотентен — после него старт API только проверит, что колонка есть. Отказ по `lock_timeout` — повторить в тихую минуту.

```bash
ssh dv@85.192.61.231 'psql "$(sed -n "s/^DATABASE_URL=//p" ~/spirits_back/.env | tail -n 1)"' < src/chat/migrations/001_custom_chat_history_channel.sql
ssh dvolkov@212.113.106.202 'psql "$(sed -n "s/^DATABASE_URL=//p" ~/spirits_back/.env | tail -n 1)"' < src/chat/migrations/001_custom_chat_history_channel.sql
```

Проверка там же: `SELECT 1 FROM information_schema.columns WHERE table_name = 'custom_chat_history' AND column_name = 'channel';` — одна строка.
