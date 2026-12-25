import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { TgRelaySettings } from './tg-relay-settings';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;

maybe('tg_bot_settings против живого Postgres', () => {
  let admin: Pool;
  let pool: Pool;
  let s: TgRelaySettings;
  const SCHEMA = 'tgrelay_settings';
  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', '005_tg_bot_settings.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql); // повторный старт API
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE tg_bot_settings');
    s = new TgRelaySettings({ query: (q: string, p?: any[]) => pool.query(q, p) } as any);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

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
