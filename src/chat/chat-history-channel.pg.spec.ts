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
