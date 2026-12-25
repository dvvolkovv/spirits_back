import { Client } from 'pg';
import { TgRouterService } from './tg-router.service';

/**
 * Хвост хода через релей и история холодного старта — против живого Postgres.
 *
 * ПОЧЕМУ ЭТОТ ФАЙЛ ИСПОЛНЯЕТ SQL. Что попадёт в ход, решает граница в запросе:
 * отметка по bigserial id (параметр — строкой, как node-pg отдаёт bigint) или
 * время последнего ответа бота. Юнит-тесты подменяют pg и SQL не исполняют.
 *
 * Главный сценарий — реплика «во время хода». Ход прочитал хвост (отметка — id
 * самой новой реплики в нём), пока он шёл, в чат написали ещё (B) — её строка
 * легла РАНЬШЕ ответа бота. Граница «после последнего ответа» B теряет; граница
 * по отметке — нет.
 *
 * КАК ГОНЯТЬ — как tg-router.only-speaker.integration.spec.ts: любая база, где
 * роль может создать TEMP-таблицу (она перекрывает настоящую только в этой
 * сессии), переменная TG_GATE_PG_URL. Без неё файл пропускается (skipped).
 */

const PG = process.env.TG_GATE_PG_URL;
const maybe = PG ? describe : describe.skip;

maybe('хвост хода через релей против живого Postgres', () => {
  jest.setTimeout(30_000);

  let client: Client;
  const pg = { query: (sql: string, params?: any[]) => client.query(sql, params) };
  const CFG = '33333333-3333-3333-3333-333333333333';
  const OTHER = '44444444-4444-4444-4444-444444444444';
  const cfg = { id: CFG, owner_user_id: 'u-owner', tg_chat_id: '-1003' } as any;
  const router = () => new TgRouterService(pg as any, null as any, null as any, null as any, null as any);

  /** Строка переписки; возвращает её id так, как его отдаёт node-pg, — строкой. */
  const say = async (role: 'user' | 'assistant' | 'system', name: string | null, content: string, configId = CFG) => {
    const r = await client.query(
      `INSERT INTO tg_bot_messages (config_id, tg_chat_id, tg_user_id, tg_user_name, role, content)
       VALUES ($1, -1003, $2, $3, $4, $5) RETURNING id`,
      [configId, role === 'user' ? 111 : null, name, role, content],
    );
    return r.rows[0].id as string;
  };

  beforeAll(async () => {
    client = new Client({ connectionString: PG });
    await client.connect();
    // Колонки и умолчания — как в migrations/001_tg_bot_schema.sql (без FK:
    // конфигов здесь нет). created_at — now(), как там: каждая вставка — свой
    // autocommit, время у строк разное, а граница «после ответа бота» видит
    // ровно то, что увидит на проде.
    await client.query(`CREATE TEMP TABLE tg_bot_messages (
      id bigserial PRIMARY KEY,
      config_id uuid NOT NULL,
      tg_chat_id bigint NOT NULL,
      tg_message_id bigint,
      tg_user_id bigint,
      tg_user_name text,
      role text NOT NULL CHECK (role IN ('user','assistant','system')),
      content text NOT NULL,
      content_type text NOT NULL DEFAULT 'text',
      tokens_charged int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  });

  afterAll(async () => {
    await client?.end();
  });

  // A — реплика прошлого хода (отметка), B — пришла, пока он шёл, R — его
  // ответ, C — новая реплика после ответа.
  let a: string;
  let r: string;
  let c: string;
  beforeEach(async () => {
    // pg_temp — именно TEMP-таблица этой сессии, а не одноимённая настоящая.
    await client.query('TRUNCATE pg_temp.tg_bot_messages');
    a = await say('user', 'Петя', 'сделай таблицу');
    await say('user', 'Вася', 'и добавь столбец итогов');
    r = await say('assistant', null, 'Готово, таблица во вложении.');
    c = await say('user', 'Петя', 'спасибо');
    await say('user', 'Чужой', 'реплика другого конфига', OTHER);
  });

  describe('pendingTail', () => {
    it('с отметкой: реплика «во время хода» попадает в хвост, lastId — самой новой', async () => {
      await expect(router().pendingTail(cfg, { names: true, afterId: a })).resolves.toEqual({
        text: '[Вася]: и добавь столбец итогов\n\n[Петя]: спасибо',
        lastId: c,
      });
    });

    it('без отметки (первый ход через релей) — после последнего ответа бота: B не видна', async () => {
      await expect(router().pendingTail(cfg, { names: true })).resolves.toEqual({ text: '[Петя]: спасибо', lastId: c });
    });

    it('отметка на самой новой реплике — хвост пуст', async () => {
      await expect(router().pendingTail(cfg, { names: false, afterId: c })).resolves.toEqual({ text: '', lastId: null });
    });

    it('кривая отметка — как без неё, запрос не падает', async () => {
      await expect(router().pendingTail(cfg, { names: true, afterId: 'abc' })).resolves.toEqual({ text: '[Петя]: спасибо', lastId: c });
    });

    it('без отметки строка упавшего хода (system) — не граница и в хвост не идёт', async () => {
      // Граница по времени ответа бота: упавший ход ответа не писал, его
      // реплики («спасибо») достаются следующему ходу вместе с новыми.
      await say('system', null, 'ход упал: timeout');
      const d = await say('user', 'Вася', 'ау');
      await expect(router().pendingTail(cfg, { names: false })).resolves.toEqual({ text: 'спасибо\n\nау', lastId: d });
    });
  });

  describe('relayColdHistory', () => {
    it('с отметкой — включает B и обрезается по отметке', async () => {
      await expect(router().relayColdHistory(cfg, { upToId: r })).resolves.toBe(
        'USER: [Петя]: сделай таблицу\n\nUSER: [Вася]: и добавь столбец итогов\n\nASSISTANT: Готово, таблица во вложении.',
      );
    });

    it('отметка хвоста (lastId прошлого хода): ответ бота после неё — в истории, реплики хвоста — нет', async () => {
      // Отметку двигает ход после себя: это id последней реплики, которую он
      // видел (A). Его ответ R лёг позже, но в историю холодного старта он
      // обязан попасть — иначе «спасибо» в хвосте было бы не на что.
      await expect(router().relayColdHistory(cfg, { upToId: a })).resolves.toBe(
        'USER: [Петя]: сделай таблицу\n\nASSISTANT: Готово, таблица во вложении.',
      );
    });

    it('без отметки — как раньше: до последнего ответа бота включительно', async () => {
      await expect(router().relayColdHistory(cfg)).resolves.toBe(
        'USER: [Петя]: сделай таблицу\n\nUSER: [Вася]: и добавь столбец итогов\n\nASSISTANT: Готово, таблица во вложении.',
      );
    });
  });
});
