import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { AgentsService } from './agents.service';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `agents_visible_to_spec_${process.pid}`;

/**
 * Тот же сценарий, что в visible-to.spec.ts, но на настоящем Postgres и с
 * настоящим файлом миграции: проверяет, что SQL в getAgents и колонка из
 * 009 действительно сходятся (NULL = ANY, пустой массив по умолчанию).
 */
maybe('visible_to против настоящего PostgreSQL', () => {
  jest.setTimeout(20_000);

  let admin: Pool;
  let pool: Pool;
  let agents: AgentsService;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });

    await pool.query(`
      CREATE TABLE agents (
        id integer PRIMARY KEY,
        name text NOT NULL UNIQUE,
        display_name text,
        description text,
        category text,
        system_prompt text,
        is_active boolean NOT NULL DEFAULT true
      )
    `);
    await pool.query(`
      CREATE TABLE agent_translations (
        entity_type text, entity_id text, locale text,
        display_name text, description text
      )
    `);
    await pool.query(`
      INSERT INTO agents (id, name, display_name, is_active) VALUES
        (1, 'Роман', 'Роман', true),
        (8, 'Герман', 'Герман', false),
        (15, 'Юлия', 'Юлия', false),
        (22, 'linkeon_voice', 'Линкеон', true)
    `);

    const migration = fs.readFileSync(
      path.join(__dirname, 'migrations', '009_agent_visible_to.sql'),
      'utf8',
    );
    await pool.query(migration);
    // Повторный прогон не должен падать: файл накатывается руками.
    await pool.query(migration);

    await pool.query(`UPDATE agents SET visible_to = ARRAY['owner'] WHERE id = 8`);
    await pool.query(`UPDATE agents SET visible_to = ARRAY['owner'] WHERE id = 22`);

    agents = new AgentsService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any, {} as any);
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  const names = async (viewer?: string) =>
    (await agents.getAgents('ru', viewer)).map((a: any) => a.name);

  it('владелец видит Германа', async () => {
    expect(await names('owner')).toEqual(['Роман', 'Герман']);
  });

  it('другой пользователь — нет', async () => {
    expect(await names('someone-else')).toEqual(['Роман']);
  });

  it('без токена — нет', async () => {
    expect(await names()).toEqual(['Роман']);
  });

  it('выключенный без visible_to скрыт и от владельца', async () => {
    expect(await names('owner')).not.toContain('Юлия');
  });

  it('служебную строку visible_to не открывает', async () => {
    expect(await names('owner')).not.toContain('linkeon_voice');
  });

  it('новые строки получают пустой список, а не NULL', async () => {
    await pool.query(`INSERT INTO agents (id, name) VALUES (30, 'Новый')`);
    const r = await pool.query(`SELECT visible_to FROM agents WHERE id = 30`);
    expect(r.rows[0].visible_to).toEqual([]);
  });
});
