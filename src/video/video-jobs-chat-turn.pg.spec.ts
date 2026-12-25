import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const read = (f: string) => fs.readFileSync(path.join(__dirname, 'migrations', f), 'utf8');
const SQL_001 = read('001_video_jobs.sql');
const SQL = read('005_video_jobs_chat_turn.sql');
// Своя схема на процесс: другие живые спеки в той же базе создают video_jobs
// своего вида и идут параллельно. Миграция находит таблицу по search_path.
const SCHEMA = `tgrelay_video_turn_${process.pid}`;

maybe('video_jobs.chat_turn_id против живого Postgres', () => {
  jest.setTimeout(30_000);
  let admin: Pool;
  let pool: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 4, options: `-c search_path=${SCHEMA}` });
    await pool.query(SQL_001);
  });
  beforeEach(async () => { await pool.query('ALTER TABLE video_jobs DROP COLUMN IF EXISTS chat_turn_id'); });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  /** Колонка chat_turn_id таблицы именно своей схемы — имя схемы явно, мимо search_path. */
  async function turnColumns(): Promise<Array<{ type: string }>> {
    const r = await admin.query(
      `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
        WHERE attrelid = '${SCHEMA}.video_jobs'::regclass AND attname = 'chat_turn_id' AND NOT attisdropped`,
    );
    return r.rows;
  }

  const insertJob = (c: { query(sql: string): Promise<unknown> }) => c.query(
    `INSERT INTO video_jobs (user_id, mode, model, quality, duration_sec, tokens_spent)
     VALUES ('u1', 'text2video', 'veo-3.1-fast', 'std', 8, 0)`,
  );

  it('добавляет колонку uuid, повторный старт проходит', async () => {
    await pool.query(SQL);
    await pool.query(SQL);
    expect(await turnColumns()).toEqual([{ type: 'uuid' }]);
  });

  it('задание без метки — NULL, с меткой — ищется по владельцу и метке', async () => {
    await pool.query(SQL);
    const turn = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const plain = await pool.query(
      `INSERT INTO video_jobs (user_id, mode, model, quality, duration_sec, tokens_spent)
       VALUES ('u1', 'text2video', 'veo-3.1-fast', 'std', 8, 0) RETURNING id`,
    );
    const tagged = await pool.query(
      `INSERT INTO video_jobs (user_id, mode, model, quality, duration_sec, tokens_spent, chat_turn_id)
       VALUES ('u1', 'text2video', 'veo-3.1-fast', 'std', 8, 0, $1) RETURNING id`,
      [turn],
    );
    const found = await pool.query(
      'SELECT id FROM video_jobs WHERE user_id = $1 AND chat_turn_id = $2 ORDER BY created_at',
      ['u1', turn],
    );
    expect(found.rows).toEqual([{ id: tagged.rows[0].id }]);
    // Именно своя вставка без метки — NULL, а не «где-то в таблице есть NULL».
    const own = await pool.query('SELECT chat_turn_id FROM video_jobs WHERE id = $1', [plain.rows[0].id]);
    expect(own.rows).toEqual([{ chat_turn_id: null }]);
  });

  it('два одновременных старта не падают, колонка одна', async () => {
    await expect(Promise.all([pool.query(SQL), pool.query(SQL)])).resolves.toHaveLength(2);
    expect(await turnColumns()).toEqual([{ type: 'uuid' }]);
  });

  it('за открытой записью ждёт не дольше lock_timeout и падает', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await insertJob(holder);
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
      await insertJob(holder);
      await expect(pool.query(SQL)).resolves.toBeDefined();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
});
