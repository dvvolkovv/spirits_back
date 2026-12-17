import { Pool } from 'pg';
import { ConfigService } from '@nestjs/config';
import { SecretsService } from '../products/secrets.service';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `vk_ads_forget_spec_${process.pid}`;
const TODAY = new Date().toISOString().slice(0, 10);

/** Клиент VK, отвечающий одним объявлением: хватает, чтобы refreshFor что-то записал. */
class Stats extends VkAdsUserStatsService {
  protected makeClient(): any {
    return {
      get: async (url: string) => {
        if (url.startsWith('/ad_plans')) return { items: [{ id: 10, name: 'План', status: 'active', delivery: 'pending' }] };
        if (url.startsWith('/banners')) return { items: [{ id: 100, name: 'Объявление', ad_plan_id: 10, status: 'active', delivery: 'pending' }] };
        return { items: [{ id: 100, rows: [{ date: TODAY, base: { shows: 5, clicks: 1, spent: '1' } }] }] };
      },
    };
  }
}

/** Отключение кабинета на живой базе: мок не докажет, что строки действительно исчезли. */
maybe('forget (pg)', () => {
  let admin: Pool;
  let pool: Pool;
  let accounts: VkAdsAccountService;
  let stats: Stats;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });
    const pg: any = { query: (s: string, p?: any[]) => pool.query(s, p) };
    const secrets = new SecretsService({ get: () => 'ab'.repeat(32) } as unknown as ConfigService);
    accounts = new VkAdsAccountService(pg, secrets);
    stats = new Stats(pg, accounts);
    await accounts.migrate();
    await stats.migrate();
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });
  beforeEach(async () => { await pool.query('TRUNCATE vk_ads_accounts, vk_user_ads_stats, vk_user_ads_meta'); });

  const count = async (t: string, uid: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM ${t} WHERE user_id = $1`, [uid])).rows[0].n;

  async function connect(uid: string) {
    await accounts.save(uid, { clientId: 'c', clientSecret: 's' }, 'Кабинет');
    expect(await stats.refreshFor(uid)).toEqual({ stored: 1 });
  }

  it('после отключения dashboardFor пуст, чужое цело', async () => {
    await connect('u1');
    await connect('u2');
    expect((await stats.dashboardFor('u1')).campaigns).toHaveLength(1);
    await accounts.forget('u1');
    expect(await stats.dashboardFor('u1')).toEqual({ campaigns: [], unassignedBanners: [], totals: { shows: 0, clicks: 0, spent: 0 }, updatedAt: null });
    for (const t of ['vk_ads_accounts', 'vk_user_ads_stats', 'vk_user_ads_meta']) {
      expect(await count(t, 'u1')).toBe(0);
      expect(await count(t, 'u2')).toBeGreaterThan(0);
    }
    expect((await stats.dashboardFor('u2')).campaigns).toHaveLength(1);
    await expect(accounts.forget('u1')).resolves.toBeUndefined();
  });

  it('повторное подключение ДРУГОГО кабинета не оставляет цифр прежнего; чужое цело', async () => {
    await connect('u1');
    await connect('u2');
    expect((await stats.dashboardFor('u1')).totals.shows).toBe(5);
    await accounts.save('u1', { clientId: 'c2', clientSecret: 's2' }, 'Другой кабинет');
    expect(await count('vk_user_ads_stats', 'u1')).toBe(0);
    expect(await count('vk_user_ads_meta', 'u1')).toBe(0);
    expect(await stats.dashboardFor('u1')).toEqual({ campaigns: [], unassignedBanners: [], totals: { shows: 0, clicks: 0, spent: 0 }, updatedAt: null });
    // ключи при этом новые, строка подключения жива
    expect(await accounts.credsFor('u1')).toEqual({ clientId: 'c2', clientSecret: 's2' });
    expect((await accounts.statusFor('u1')).cabinetName).toBe('Другой кабинет');
    expect(await count('vk_user_ads_stats', 'u2')).toBeGreaterThan(0);
    expect(await count('vk_user_ads_meta', 'u2')).toBeGreaterThan(0);
    // и следующая выгрузка наполняет уже новый кабинет
    expect(await stats.refreshFor('u1')).toEqual({ stored: 1 });
  });

  it('строки в базе есть, кабинета нет — сводка пуста (гонку закрывает гейт в чтении)', async () => {
    // Выгрузка могла успеть вставить строки в узкое окно между проверкой и коммитом forget.
    await connect('u1');
    await pool.query('DELETE FROM vk_ads_accounts WHERE user_id = $1', ['u1']);
    expect(await count('vk_user_ads_stats', 'u1')).toBeGreaterThan(0);
    expect(await count('vk_user_ads_meta', 'u1')).toBeGreaterThan(0);
    expect(await stats.dashboardFor('u1')).toEqual({ campaigns: [], unassignedBanners: [], totals: { shows: 0, clicks: 0, spent: 0 }, updatedAt: null });
  });

  it('выгрузка, начатая до отключения, не возвращает данные после него', async () => {
    // Часовой тик взял ключи, человек нажал «отключить», тик дописал ответ VK.
    await accounts.save('u1', { clientId: 'c', clientSecret: 's' }, null);
    const real = accounts.credsFor.bind(accounts);
    jest.spyOn(accounts, 'credsFor').mockImplementation(async (id) => {
      const c = await real(id);
      await accounts.forget(id);
      return c;
    });
    await stats.refreshFor('u1');
    expect(await count('vk_user_ads_stats', 'u1')).toBe(0);
    expect(await count('vk_user_ads_meta', 'u1')).toBe(0);
  });
});
