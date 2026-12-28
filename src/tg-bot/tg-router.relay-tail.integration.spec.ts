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
    // Чат конфига — для выборок переписки: они берут строки только текущего чата.
    await client.query(`CREATE TEMP TABLE tg_bot_configs (id uuid PRIMARY KEY, tg_chat_id bigint)`);
    await client.query(`INSERT INTO tg_bot_configs VALUES ('${CFG}', -1003), ('${OTHER}', -1003)`);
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

  describe('напоминания бота', () => {
    const texts = async (after: string | null) => (await router().remindersSince(cfg, after)).map((x) => x.text);

    it('после отметки — видны ходу, но хвостом не считаются; сбойные строки — не они', async () => {
      await router().persistReminder(cfg, '⏰ Позвонить');
      await say('system', null, 'ход упал: сеть');
      expect(await texts(c)).toEqual(['⏰ Позвонить']);
      expect((await router().remindersSince(cfg, c))[0].at).toBeInstanceOf(Date);
      await expect(router().pendingTail(cfg, { names: false, afterId: c })).resolves.toEqual({ text: '', lastId: null });
    });

    it('без отметки — после последнего ответа бота; граница хвоста от напоминания не сдвигается', async () => {
      await router().persistReminder(cfg, '⏰ Позвонить');
      expect(await texts(null)).toEqual(['⏰ Позвонить']);
      await expect(router().pendingTail(cfg, { names: false })).resolves.toEqual({ text: 'спасибо', lastId: c });
    });

    it('уже поданное (до отметки) и чужой конфиг не повторяются; не больше пяти последних, по порядку', async () => {
      await router().persistReminder(cfg, 'старое');
      const mark = await say('user', 'Петя', 'ок');
      await say('system', null, 'напоминание: чужое', OTHER);
      for (let n = 1; n <= 7; n++) await router().persistReminder(cfg, `№${n}`);
      expect(await texts(mark)).toEqual(['№3', '№4', '№5', '№6', '№7']);
    });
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

  describe('relayMissed', () => {
    it('с отметкой: реплики между сессией и отметкой с ответами; «во время хода» — не здесь, а в хвосте', async () => {
      // Сессия видела разговор до A; отметка — на «спасибо» (C), D пришла позже.
      const d = await say('user', 'Вася', 'новое');
      await say('system', null, 'ход упал: timeout');
      const got = await router().relayMissed(cfg, { afterId: a, upToId: c });
      expect(got.text).toBe('USER: [Вася]: и добавь столбец итогов\n\nASSISTANT: Готово, таблица во вложении.\n\nUSER: [Петя]: спасибо');
      expect(got.lastId).toBe(c);
      await expect(router().pendingTail(cfg, { names: true, afterId: c })).resolves.toEqual({ text: '[Вася]: новое', lastId: d });
    });

    it('без отметки: блок и хвост делят переписку ровно по последнему ответу бота, и при равном времени', async () => {
      await client.query(`UPDATE tg_bot_messages SET created_at = (SELECT created_at FROM tg_bot_messages WHERE id = $1) WHERE id = $2`, [r, c]);
      const d = await say('user', 'Вася', 'новое');
      const missed = await router().relayMissed(cfg, { afterId: a });
      expect(missed.text).toContain('спасибо');
      expect(missed.text).not.toContain('новое');
      await expect(router().pendingTail(cfg, { names: true })).resolves.toEqual({ text: '[Вася]: новое', lastId: d });
    });

    it('только ответы бота — это ответ самой сессии: пусто', async () => {
      const b = await say('user', 'Петя', 'ещё');
      await say('assistant', null, 'и это готово');
      await expect(router().relayMissed(cfg, { afterId: b, upToId: b })).resolves.toEqual({ text: '', lastId: null });
    });

    it('больше предела — последние строки и пометка о пропуске', async () => {
      for (let n = 1; n <= 25; n++) await say('user', 'Петя', `реплика ${n}.`);
      const last = await say('user', 'Петя', 'последняя');
      const got = await router().relayMissed(cfg, { afterId: a, upToId: last });
      expect(got.text.startsWith('(пропущено более ранних реплик)\n')).toBe(true);
      expect(got.text.split('\n\n')).toHaveLength(20);
      expect(got.text).toContain('последняя');
      expect(got.text).not.toContain('реплика 6.');
      expect(got.lastId).toBe(last);
    });
  });

  describe('чат конфига сменился', () => {
    afterEach(async () => {
      await client.query('UPDATE tg_bot_configs SET tg_chat_id = -1003 WHERE id = $1', [CFG]);
    });

    it('другая группа (reissueClaim): строки прежней не видны ни хвосту, ни истории, ни блоку пропущенного', async () => {
      await client.query('UPDATE tg_bot_configs SET tg_chat_id = -9009 WHERE id = $1', [CFG]);
      const moved = { ...cfg, tg_chat_id: '-9009' };
      await expect(router().pendingTail(moved, { names: true, afterId: a })).resolves.toEqual({ text: '', lastId: null });
      await expect(router().relayColdHistory(moved, { upToId: c })).resolves.toBe('');
      await expect(router().relayMissed(moved, { afterId: a, upToId: c })).resolves.toEqual({ text: '', lastId: null });
      // Старый путь (loadHistory) — тоже.
      await expect((router() as any).loadHistory(moved)).resolves.toEqual([]);
    });

    it('супергруппа (moveToChat) опередила запись реплики: ход находит её под своим прежним чатом', async () => {
      // Вебхуки идут параллельно: пока ход распознавал голос, группа переехала.
      await client.query('UPDATE tg_bot_configs SET tg_chat_id = -1007 WHERE id = $1', [CFG]);
      await client.query('UPDATE tg_bot_messages SET tg_chat_id = -1007 WHERE config_id = $1', [CFG]);
      const d = await say('user', 'Вася', 'голосовое');
      await expect(router().pendingTail(cfg, { names: true, afterId: c })).resolves.toEqual({ text: '[Вася]: голосовое', lastId: d });
      const old = await (router() as any).loadHistory(cfg);
      expect(old.map((m: any) => m.content)).toEqual(expect.arrayContaining(['[Петя]: спасибо', '[Вася]: голосовое']));
    });
  });
});
