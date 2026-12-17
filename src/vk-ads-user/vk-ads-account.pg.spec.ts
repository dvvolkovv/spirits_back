import { Pool } from 'pg';
import { ConfigService } from '@nestjs/config';
import { SecretsService } from '../products/secrets.service';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
// Своя схема на процесс — как в context-reset.pg.spec.ts: общая таблица гонялась бы.
const SCHEMA = `vk_ads_account_spec_${process.pid}`;
const CREDS = { clientId: 'cid-12345', clientSecret: 'S3CR3T-never-in-db' };

maybe('VkAdsAccountService (pg)', () => {
  let admin: Pool;
  let pool: Pool;
  let svc: VkAdsAccountService;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });
    const secrets = new SecretsService({ get: () => 'ab'.repeat(32) } as unknown as ConfigService);
    svc = new VkAdsAccountService({ query: (sql: string, p?: any[]) => pool.query(sql, p) } as any, secrets);
    await svc.migrate();
    await svc.migrate(); // повторный старт не падает
    // forget стирает и таблицы статистики — в проде их создаёт та же загрузка модуля.
    await new VkAdsUserStatsService({ query: (sql: string, p?: any[]) => pool.query(sql, p) } as any, svc).migrate();
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });
  beforeEach(async () => { await pool.query('TRUNCATE vk_ads_accounts'); });

  it('Buffer -> bytea -> Buffer: ключи читаются обратно, в колонке шифртекст', async () => {
    await svc.save('u1', CREDS, 'Кабинет');
    const raw = await pool.query('SELECT secrets_encrypted FROM vk_ads_accounts WHERE user_id = $1', ['u1']);
    expect(Buffer.isBuffer(raw.rows[0].secrets_encrypted)).toBe(true);
    expect(raw.rows[0].secrets_encrypted.toString('latin1')).not.toContain(CREDS.clientSecret);
    expect(await svc.credsFor('u1')).toEqual(CREDS);
  });

  it('повторный save — ON CONFLICT DO UPDATE: одна строка, новые ключи, сброс проверки', async () => {
    await svc.save('u1', CREDS, 'A');
    await svc.markChecked('u1', false, 'bad_key');
    await svc.save('u1', { clientId: 'n', clientSecret: 'm' }, 'B');
    const n = await pool.query('SELECT count(*)::int AS n FROM vk_ads_accounts');
    expect(n.rows[0].n).toBe(1);
    expect(await svc.credsFor('u1')).toEqual({ clientId: 'n', clientSecret: 'm' });
    expect(await svc.statusFor('u1')).toEqual({
      connected: true, cabinetName: 'B', checkedAt: null, lastReason: null,
    });
  });

  it('checked_at — настоящий timestamptz, отдаётся ISO-строкой', async () => {
    await svc.save('u1', CREDS, null);
    await svc.markChecked('u1', true, null);
    const raw = await pool.query('SELECT checked_at FROM vk_ads_accounts WHERE user_id = $1', ['u1']);
    expect(raw.rows[0].checked_at).toBeInstanceOf(Date);
    const st = await svc.statusFor('u1');
    expect(st.checkedAt).toBe(raw.rows[0].checked_at.toISOString());
    expect(Math.abs(Date.now() - Date.parse(st.checkedAt!))).toBeLessThan(60_000);
  });

  it('markChecked: причина сохраняется, ok её стирает; без строки — не падает', async () => {
    await svc.save('u1', CREDS, null);
    await svc.markChecked('u1', false, 'no_rights');
    expect((await svc.statusFor('u1')).lastReason).toBe('no_rights');
    await svc.markChecked('u1', true, null);
    expect((await svc.statusFor('u1')).lastReason).toBeNull();
    await expect(svc.markChecked('ghost', false, 'bad_key')).resolves.toBeUndefined();
  });

  it('чужая коробка в строке — credsFor падает', async () => {
    await svc.save('u1', CREDS, null);
    await svc.save('u2', CREDS, null);
    await pool.query(
      `UPDATE vk_ads_accounts SET secrets_encrypted = (SELECT secrets_encrypted FROM vk_ads_accounts WHERE user_id='u1') WHERE user_id='u2'`,
    );
    await expect(svc.credsFor('u2')).rejects.toThrow();
  });

  it('forget и connectedUserIds', async () => {
    await svc.save('u1', CREDS, null);
    await svc.save('u2', CREDS, null);
    await svc.forget('u1');
    expect(await svc.connectedUserIds()).toEqual(['u2']);
    expect(await svc.credsFor('u1')).toBeNull();
  });
});
