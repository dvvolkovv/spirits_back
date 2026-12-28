import { Client } from 'pg';
import { TgRelaySettings } from './tg-relay-settings';
import { TgRelayTurnService } from './tg-relay-turn.service';
import { TgRouterService } from './tg-router.service';

/**
 * Перенос старой лички в ленту веба — против живого Postgres.
 *
 * ПОЧЕМУ ЭТОТ ФАЙЛ ИСПОЛНЯЕТ SQL. Граница переноса — последний ответ бота. В
 * базе created_at хранит микросекунды, а node-pg отдаёт timestamptz JS-датой с
 * миллисекундами: граница «created_at <= время ответа», прошедшая через JS,
 * отсекала сам граничный ответ. Граница по id (bigserial, строкой) — нет.
 * Юнит-тесты подменяют pg и этого не видят.
 *
 * Хвост хода берёт настоящий TgRouterService.pendingTail: без отметки его
 * граница — после последнего ответа бота, в SQL. Перенос и хвост вместе
 * должны покрыть переписку без дыр и без повторов.
 *
 * КАК ГОНЯТЬ — как tg-router.relay-tail.integration.spec.ts: любая база, где
 * роль может создать TEMP-таблицы (они перекрывают настоящие только в этой
 * сессии), переменная TG_GATE_PG_URL. Без неё файл пропускается (skipped).
 */

const PG = process.env.TG_GATE_PG_URL;
const maybe = PG ? describe : describe.skip;

maybe('перенос старой лички против живого Postgres', () => {
  jest.setTimeout(30_000);

  let client: Client;
  const pg = { query: (sql: string, params?: any[]) => client.query(sql, params) };
  const CFG = '55555555-5555-5555-5555-555555555555';
  const cfg = { id: CFG, owner_user_id: 'u-owner', tg_chat_id: '777', preset_agent_id: '12' } as any;
  const TURN = '0b8c3f2e-1111-4222-8333-944445555666';

  /** Строка переписки лички со временем `ago` назад плюс микросекунды; id — строкой, как от node-pg. */
  const say = async (role: 'user' | 'assistant', content: string, ago: string, micros: number) => {
    const r = await client.query(
      `INSERT INTO tg_bot_messages (config_id, tg_chat_id, tg_user_id, role, content, created_at)
       VALUES ($1, 777, $2, $3, $4,
               date_trunc('second', now()) - $5::interval + make_interval(secs => $6::double precision / 1000000))
       RETURNING id`,
      [CFG, role === 'user' ? 111 : null, role, content, ago, micros],
    );
    return r.rows[0].id as string;
  };

  beforeAll(async () => {
    client = new Client({ connectionString: PG });
    await client.connect();
    // Колонки — как в migrations/001_tg_bot_schema.sql, 005_tg_bot_settings.sql и
    // src/chat/migrations/001_custom_chat_history_channel.sql (без FK).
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
    await client.query(`CREATE TEMP TABLE custom_chat_history (
      id serial PRIMARY KEY, session_id text NOT NULL, sender_type varchar(10) NOT NULL, agent integer,
      content text NOT NULL, created_at timestamptz DEFAULT now(),
      message_type varchar(20) NOT NULL DEFAULT 'text', tokens_used integer DEFAULT 0, channel varchar(16)
    )`);
    await client.query(`CREATE TEMP TABLE user_id (internal_id text PRIMARY KEY, state text NOT NULL)`);
    // Чат конфига — для выборок переписки: они берут строки только текущего чата.
    await client.query(`CREATE TEMP TABLE tg_bot_configs (id uuid PRIMARY KEY, tg_chat_id bigint)`);
    await client.query(`INSERT INTO tg_bot_configs VALUES ('${CFG}', 777)`);
    await client.query(`CREATE TEMP TABLE tg_bot_settings (
      key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    )`);
  });

  afterAll(async () => {
    await client?.end();
  });

  let answerId: string;
  beforeEach(async () => {
    // pg_temp — именно TEMP-таблицы этой сессии, а не одноимённые настоящие.
    await client.query('TRUNCATE pg_temp.tg_bot_messages, pg_temp.custom_chat_history, pg_temp.user_id, pg_temp.tg_bot_settings');
    await client.query(`INSERT INTO user_id (internal_id, state) VALUES ('u-owner', 'active')`);
    await say('user', 'идея про сад', '2 hours', 100_001);
    // Граничный ответ бота — с микросекундами, которых нет в JS-дате.
    answerId = await say('assistant', 'записал', '1 hour', 123_456);
    await say('user', 'новая реплика', '1 minute', 7);
  });

  function make() {
    const real = new TgRouterService(pg as any, null as any, null as any, null as any, null as any);
    const router = {
      ownerLanguage: jest.fn(async () => 'ru'),
      privateAssistantId: jest.fn(async () => '12'),
      pendingTail: jest.fn((c: any, o: any) => real.pendingTail(c, o)),
    };
    const chat = {
      buildUploadHandoff: jest.fn(async () => ({
        baseSessionId: 'u-owner_12_ru', sessionId: 'u-owner_12_ru', systemPrompt: 'ВЕБ-ПЕРСОНА', history: '',
        uploadContext: '', products: { products_token: 'x', products_mcp_url: 'x' },
        linkeon: { linkeon_token: 'x', linkeon_mcp_url: 'x' }, profilingBlocks: {}, userLanguage: 'ru',
      })),
      waitConversationIdle: jest.fn(async () => true),
      finalizeUploadHandoffForDispatch: jest.fn(async (_u: string, h: any) => h),
      taleridAgentFields: jest.fn(async () => null),
      runChannelTurn: jest.fn(async (_p: any): Promise<any> => ({
        text: 'Готово', failed: false, tokens: 1, usd: 0.01, files: [], videoJobIds: [], durationMs: 1,
      })),
      saveChannelRow: jest.fn(async () => {}),
    };
    const svc = new TgRelayTurnService(pg as any, new TgRelaySettings(pg as any), router as any, chat as any);
    return { svc, chat };
  }

  it('граница через JS-дату отсекла бы ответ бота — данные теста это воспроизводят', async () => {
    const b = await client.query(`SELECT max(created_at) AS until FROM tg_bot_messages WHERE role = 'assistant'`);
    const viaJs = await client.query(
      `SELECT count(*)::int AS n FROM tg_bot_messages WHERE role = 'assistant' AND created_at <= $1`,
      [new Date(b.rows[0].until).toISOString()],
    );
    expect(viaJs.rows[0].n).toBe(0);
  });

  it('перенос по id: граничный ответ бота в ленте, реплика после него — хвостом хода', async () => {
    const { svc, chat } = make();
    await svc.generate({
      cfg, ownerFirstName: 'Дмитрий', personal: true, attachments: [], workspace: null, turn: TURN, onTool: () => {},
    });

    const feed = await client.query(
      `SELECT session_id, sender_type, agent, content, channel FROM custom_chat_history ORDER BY created_at`,
    );
    expect(feed.rows).toEqual([
      { session_id: 'u-owner_12', sender_type: 'human', agent: 12, content: 'идея про сад', channel: 'telegram' },
      { session_id: 'u-owner_12', sender_type: 'ai', agent: 12, content: 'записал', channel: 'telegram' },
    ]);
    // Время строк ленты — исходное, с микросекундами.
    const same = await client.query(
      `SELECT count(*)::int AS n FROM custom_chat_history h JOIN tg_bot_messages m ON m.content = h.content
        WHERE h.created_at = m.created_at`,
    );
    expect(same.rows[0].n).toBe(2);

    const message: string = chat.runChannelTurn.mock.calls[0][0].message;
    expect(message).toMatch(/до объединения/);
    expect(message).toContain('Ты: записал');
    expect(message.endsWith('новая реплика')).toBe(true);
    expect(message.split('новая реплика')).toHaveLength(2);

    const st = await client.query(`SELECT value FROM tg_bot_settings WHERE key = $1`, [`private_legacy:${CFG}`]);
    expect(st.rows[0].value).toMatchObject({ state: 'done', untilId: answerId, rows: 2, briefPending: false });
  });

  it('второй ход не переносит повторно и блок не подаёт', async () => {
    const first = make();
    await first.svc.generate({
      cfg, ownerFirstName: 'Д', personal: true, attachments: [], workspace: null, turn: TURN, onTool: () => {},
    });
    const second = make();
    await second.svc.generate({
      cfg, ownerFirstName: 'Д', personal: true, attachments: [], workspace: null, turn: TURN, onTool: () => {},
    });
    const n = await client.query(`SELECT count(*)::int AS n FROM custom_chat_history`);
    expect(n.rows[0].n).toBe(2);
    expect(second.chat.runChannelTurn.mock.calls[0][0].message).not.toMatch(/до объединения/);
  });
});
