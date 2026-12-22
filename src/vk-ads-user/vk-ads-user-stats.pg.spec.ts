import { Pool } from 'pg';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `vk_user_stats_spec_${process.pid}`;
const TODAY = new Date().toISOString().slice(0, 10);

maybe('VkAdsUserStatsService (pg)', () => {
  let admin: Pool;
  let pool: Pool;
  let svc: VkAdsUserStatsService;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 2, options: `-c search_path=${SCHEMA}` });
    svc = new VkAdsUserStatsService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any, {} as any);
    await svc.migrate();
    await svc.migrate();
    // Запись цифр идёт только при подключённом кабинете — нужна и таблица ключей.
    await pool.query(`CREATE TABLE vk_ads_accounts (user_id text PRIMARY KEY)`);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });
  beforeEach(async () => { await pool.query('TRUNCATE vk_user_ads_stats, vk_user_ads_meta, vk_ads_accounts'); });

  async function seed(uid: string, planId: number, bannerId: number, rows: Array<[string, number, number, string]>) {
    // Сводка отдаёт данные только подключённого кабинета — у посева он есть.
    await pool.query(`INSERT INTO vk_ads_accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    await pool.query(
      `INSERT INTO vk_user_ads_meta (user_id, kind, id, plan_id, name, state) VALUES
         ($1,'plan',$2,NULL,$4,'delivering'), ($1,'banner',$3,$2,$5,'delivering')`,
      [uid, planId, bannerId, `Кампания ${uid}`, `Объявление ${uid}`],
    );
    for (const [date, shows, clicks, spent] of rows) {
      await pool.query(
        `INSERT INTO vk_user_ads_stats (user_id, date, banner_id, ad_plan_id, shows, clicks, spent) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uid, date, bannerId, planId, shows, clicks, spent],
      );
    }
  }

  it('markOwnAction меняет состояние кампании в сводке сразу и только у владельца', async () => {
    // Одинаковый номер плана у двоих: граница — user_id, а не номер VK.
    await seed('u1', 10, 100, [[TODAY, 1, 0, '0.01']]);
    await seed('u2', 10, 200, [[TODAY, 1, 0, '0.01']]);
    await svc.markOwnAction('u1', 10, 'paused');
    expect((await svc.dashboardFor('u1', 30)).campaigns[0].state).toBe('paused');
    expect((await svc.dashboardFor('u2', 30)).campaigns[0].state).toBe('delivering');
    // Объявление кампании не трогается: в VK мы гасим план, а не его.
    expect((await svc.dashboardFor('u1', 30)).campaigns[0].banners[0].state).toBe('delivering');
  });

  it('markOwnAction по кампании, которой ещё нет в сводке, молчит', async () => {
    await expect(svc.markOwnAction('u1', 999, 'active_idle')).resolves.toBeUndefined();
  });

  it('dashboardFor на живой базе: только свои кампании, spent складывается точно', async () => {
    // Один и тот же banner_id у двух пользователей — ключ обязан различать по user_id.
    await seed('u1', 10, 100, [[TODAY, 100, 10, '0.10'], ['2000-01-01', 5, 5, '5'], [TODAY.slice(0, 8) + '01', 0, 0, '0.20']]);
    await seed('u2', 20, 100, [[TODAY, 7000, 700, '777.77']]);
    const d = await svc.dashboardFor('u1', 30);
    expect(d.campaigns.map((c) => c.planId)).toEqual([10]);
    expect(JSON.stringify(d)).not.toContain('u2');
    // 0.10 + 0.20 без дрейфа double; строка 2000-01-01 вне окна.
    expect(d.campaigns[0].spent).toBe(0.3);
    expect(d.totals).toEqual({ shows: 100, clicks: 10, spent: 0.3 });
    expect(d.updatedAt).toEqual(expect.any(String));
  });

  it('пользователь без данных — пусто, а не чужое', async () => {
    await seed('u2', 20, 200, [[TODAY, 1, 1, '1']]);
    expect(await svc.dashboardFor('u1')).toEqual({ campaigns: [], unassignedBanners: [], totals: { shows: 0, clicks: 0, spent: 0 }, updatedAt: null });
  });

  it('refreshFor на живой базе: повтор обновляет строки, а не копит; устаревшие метаданные уходят', async () => {
    let plans = [{ id: 10, name: 'A', status: 'active' }, { id: 11, name: 'B', status: 'active' }];
    const client = { get: async (p: string) =>
      p.includes('/ad_plans.json') ? { items: plans }
      : p.includes('/banners.json') ? { items: [{ id: 100, ad_plan_id: 10, name: 'x', status: 'active' }] }
      : { items: [{ id: 100, rows: [{ date: TODAY, base: { shows: 3, clicks: 1, spent: '1.5' } }] }] } };
    const accounts = { credsFor: async () => ({ clientId: 'c', clientSecret: 's' }), markChecked: async () => undefined };
    const s = new VkAdsUserStatsService({ query: (q: string, p?: any[]) => pool.query(q, p) } as any, accounts as any);
    (s as any).makeClient = () => client;
    await pool.query(`INSERT INTO vk_ads_accounts (user_id) VALUES ('u1')`);
    expect(await s.refreshFor('u1')).toEqual({ stored: 1 });
    plans = [plans[0]];
    expect(await s.refreshFor('u1')).toEqual({ stored: 1 });
    expect((await pool.query('SELECT count(*)::int n FROM vk_user_ads_stats')).rows[0].n).toBe(1);
    expect((await pool.query(`SELECT count(*)::int n FROM vk_user_ads_meta WHERE kind='plan'`)).rows[0].n).toBe(1);
    expect((await s.dashboardFor('u1')).campaigns[0]).toMatchObject({ planId: 10, name: 'A', shows: 3, spent: 1.5 });
  });

  it('баннер без кампании на живой базе: виден отдельно, итоги = сумма строк', async () => {
    await seed('u1', 10, 100, [[TODAY, 100, 10, '1.10']]);
    await pool.query(`INSERT INTO vk_user_ads_meta (user_id, kind, id, plan_id, name, state) VALUES ('u1','banner',101,99,'Сирота','idle')`);
    await pool.query(`INSERT INTO vk_user_ads_stats (user_id, date, banner_id, ad_plan_id, shows, clicks, spent) VALUES ('u1',$1,101,99,5,1,'2.20')`, [TODAY]);
    const d = await svc.dashboardFor('u1');
    expect(d.unassignedBanners.map((b) => b.bannerId)).toEqual([101]);
    expect(d.totals).toEqual({ shows: 105, clicks: 11, spent: 3.3 });
  });
});
