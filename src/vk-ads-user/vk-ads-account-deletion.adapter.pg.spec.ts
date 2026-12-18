import { Pool } from 'pg';
import { ConfigService } from '@nestjs/config';
import { SecretsService } from '../products/secrets.service';
import type { DeletionJobRow } from '../account-deletion/account-deletion.types';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';
import { VkAdDraftService } from './vk-ad-draft.service';
import { VkAdsAccountDeletionAdapter } from './vk-ads-account-deletion.adapter';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `vk_ads_del_spec_${process.pid}`;
const GEN = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const OLD_GEN = '11111111-2222-4333-8444-555555555555';
const TABLES = ['vk_ads_accounts', 'vk_user_ads_stats', 'vk_user_ads_meta', 'vk_ad_drafts'];

/** Удаление на живой базе: проверяем, что свои строки исчезли, а чужие и vk_ads_stats остались. */
maybe('VkAdsAccountDeletionAdapter (pg)', () => {
  let admin: Pool;
  let pool: Pool;
  // Останавливать нечего: эта спека про SQL на живой базе, а не про вызовы к VK.
  const adapter = new VkAdsAccountDeletionAdapter(
    { register: () => undefined } as any,
    { runningFor: async () => [] } as any,
    { stop: async () => undefined } as any,
  );
  const ctx = () => ({ assertCurrent: async () => undefined, db: { query: (s: string, p?: any[]) => pool.query(s, p) } }) as any;
  const job = (t: string, userId = 'u1', deletionId = GEN) =>
    ({ id: 'j', deletionId, userId, resourceType: t, resourceKey: 'vk-ads', phase: 'purge', payload: {} }) as unknown as DeletionJobRow;
  const count = async (t: string, uid: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM ${t} WHERE user_id = $1`, [uid])).rows[0].n;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });
    const pg: any = { query: (s: string, p?: any[]) => pool.query(s, p) };
    const accounts = new VkAdsAccountService(pg, new SecretsService({ get: () => 'ab'.repeat(32) } as unknown as ConfigService));
    await accounts.migrate();
    await new VkAdsUserStatsService(pg, accounts, {} as any).migrate();
    await new VkAdDraftService(pg).migrate();
    // Минимальная копия user_id: только то, что читает generation predicate.
    await pool.query(`CREATE TABLE user_id (internal_id text PRIMARY KEY, state text, deletion_id uuid)`);
    // Чужой контур: адаптер не вправе его касаться.
    await pool.query(`CREATE TABLE vk_ads_stats (user_id text, shows int)`);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE vk_ads_accounts, vk_user_ads_stats, vk_user_ads_meta, vk_ad_drafts, user_id, vk_ads_stats');
    await pool.query(`INSERT INTO user_id VALUES ('u1','deleted',$1), ('u2','active',NULL)`, [GEN]);
    for (const u of ['u1', 'u2']) {
      await pool.query(`INSERT INTO vk_ads_accounts (user_id, secrets_encrypted) VALUES ($1, '\\x00')`, [u]);
      await pool.query(`INSERT INTO vk_user_ads_stats (user_id, date, banner_id) VALUES ($1, current_date, 1)`, [u]);
      await pool.query(`INSERT INTO vk_user_ads_meta (user_id, kind, id, name, state) VALUES ($1,'plan',1,'Кампания','active')`, [u]);
      await pool.query(`INSERT INTO vk_ads_stats VALUES ($1, 5)`, [u]);
      await pool.query(`INSERT INTO vk_ad_drafts (user_id, title) VALUES ($1, 'Кампания')`, [u]);
    }
  });

  it('purge: свои строки исчезли во всех трёх таблицах, чужие и vk_ads_stats целы', async () => {
    await adapter.execute(job('vk-ads.purge'), ctx());
    for (const t of TABLES) {
      expect(await count(t, 'u1')).toBe(0);
      expect(await count(t, 'u2')).toBe(1);
    }
    expect(await count('vk_ads_stats', 'u1')).toBe(1);
    expect(await count('vk_ads_stats', 'u2')).toBe(1);
  });

  it('повторный purge не падает', async () => {
    await adapter.execute(job('vk-ads.purge'), ctx());
    await expect(adapter.execute(job('vk-ads.purge'), ctx())).resolves.toBeUndefined();
  });

  it('stop убирает только ключи', async () => {
    await adapter.execute(job('vk-ads.stop'), ctx());
    expect(await count('vk_ads_accounts', 'u1')).toBe(0);
    expect(await count('vk_user_ads_stats', 'u1')).toBe(1);
    expect(await count('vk_ads_accounts', 'u2')).toBe(1);
  });

  it('чужое поколение удаления не стирает ничего (пользователь снова активен)', async () => {
    await adapter.execute(job('vk-ads.purge', 'u1', OLD_GEN), ctx());
    for (const t of TABLES) expect(await count(t, 'u1')).toBe(1);
    await adapter.execute(job('vk-ads.purge', 'u2', GEN), ctx());
    for (const t of TABLES) expect(await count(t, 'u2')).toBe(1);
  });
});
