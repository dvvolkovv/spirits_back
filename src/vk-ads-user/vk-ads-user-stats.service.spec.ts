import { VkAdsDecryptError } from './vk-ads-account.service';
import { VkAdsError } from './vk-ads.client';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';

const TODAY = new Date().toISOString().slice(0, 10);

/**
 * Поддельный pg в памяти. Запросы различаются ИМЕНОВАННЫМИ МАРКЕРАМИ в SQL
 * комментариями-метками вида vk-user-stats:имя внутри SQL, а не первым словом: похожий будущий запрос иначе
 * уехал бы не в ту ветку и дал зелёный тест на сломанном коде. Неизвестный
 * маркер — исключение. Условие `user_id = $1` фейк применяет, только если оно
 * есть в тексте SQL: снятая из WHERE проверка владельца тут же краснит тест.
 */
function fakePg() {
  const stats = new Map<string, any>();
  const meta = new Map<string, any>();
  const query = jest.fn(async (sql: string, p: any[] = []) => {
    const m = /vk-user-stats:([a-z-]+)/.exec(sql)?.[1];
    const scoped = /user_id\s*=\s*\$1/.test(sql);
    switch (m) {
      case 'upsert-stats': {
        const [uid, dates, bids, plans, shows, clicks, spent] = p;
        dates.forEach((d: string, i: number) =>
          stats.set(`${uid}|${d}|${bids[i]}`, { user_id: uid, date: d, banner_id: bids[i], ad_plan_id: plans[i], shows: shows[i], clicks: clicks[i], spent: spent[i], fetched_at: new Date('2026-12-17T10:00:00Z') }));
        return { rows: [] };
      }
      case 'upsert-meta': {
        const [uid, kinds, ids, plans, names, states] = p;
        kinds.forEach((k: string, i: number) =>
          meta.set(`${uid}|${k}|${ids[i]}`, { user_id: uid, kind: k, id: ids[i], plan_id: plans[i], name: names[i], state: states[i] }));
        return { rows: [] };
      }
      case 'prune-meta': {
        const [uid, kinds, ids] = p;
        const keep = new Set(kinds.map((k: string, i: number) => `${uid}|${k}|${ids[i]}`));
        for (const k of [...meta.keys()]) if (k.startsWith(`${uid}|`) && !keep.has(k)) meta.delete(k);
        return { rows: [] };
      }
      case 'dash-meta':
        return { rows: [...meta.values()].filter((r) => !scoped || r.user_id === p[0]) };
      case 'dash-sums': {
        const days = Number(p[1]);
        const from = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
        const agg = new Map<string, any>();
        for (const r of stats.values()) {
          if (scoped && r.user_id !== p[0]) continue;
          if (r.date < from) continue;
          const k = `${r.user_id}|${r.banner_id}`;
          const a = agg.get(k) ?? { banner_id: r.banner_id, ad_plan_id: r.ad_plan_id, shows: 0, clicks: 0, spent: 0 };
          a.shows += r.shows; a.clicks += r.clicks; a.spent += Number(r.spent);
          agg.set(k, a);
        }
        return { rows: [...agg.values()].map((a) => ({ ...a, spent: a.spent.toFixed(2) })) };
      }
      case 'dash-fetched': {
        const ts = [...stats.values()].filter((r) => !scoped || r.user_id === p[0]).map((r) => r.fetched_at.getTime());
        return { rows: [{ last: ts.length ? new Date(Math.max(...ts)) : null }] };
      }
      default:
        throw new Error(`fakePg: неизвестный запрос ${sql.slice(0, 60)}`);
    }
  });
  // Advisory-лок как в PgService.tryAdvisoryLock: занятый — null; общий на «процессы».
  const lockState = { held: false, taken: 0 };
  const tryAdvisoryLock = jest.fn(async () => {
    if (lockState.held) return null;
    lockState.held = true; lockState.taken++;
    return { release: jest.fn(async () => { lockState.held = false; }) };
  });
  return { pg: { query, tryAdvisoryLock } as any, stats, meta, lockState };
}

type VkData = { plans?: any[]; banners?: any[]; stat?: any[]; raw?: any };
function vkClient(d: VkData | Error) {
  return {
    get: jest.fn(async (path: string) => {
      if (d instanceof Error) throw d;
      if (d.raw !== undefined) return d.raw;
      if (path.includes('/ad_plans.json')) return { items: d.plans ?? [] };
      if (path.includes('/banners.json')) return { items: d.banners ?? [] };
      if (path.includes('/statistics/banners/day.json')) return { items: d.stat ?? [] };
      throw new Error(`неожиданный путь ${path}`);
    }),
  };
}

const DATA: VkData = {
  plans: [{ id: 10, name: 'Кампания А', status: 'active', delivery: 'delivering' }],
  banners: [{ id: 100, name: 'Объявление 1', ad_plan_id: 10, status: 'active', delivery: 'delivering' }],
  stat: [{ id: 100, rows: [{ date: TODAY, base: { shows: '1000', clicks: '50', spent: '120.50' } }] }],
};

function setup(ids: string[] = ['u1'], clients: Record<string, any> = {}) {
  const f = fakePg();
  const accounts = {
    connectedUserIds: jest.fn(async () => ids),
    credsFor: jest.fn(async (u: string) => ({ clientId: `c-${u}`, clientSecret: `s-${u}` })),
    markChecked: jest.fn(async () => undefined),
  };
  const launch = { syncStates: jest.fn(async () => undefined) };
  const svc = new VkAdsUserStatsService(f.pg, accounts as any, launch as any);
  (svc as any).makeClient = (creds: any) => clients[creds.clientId.slice(2)];
  (svc as any).log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  return { ...f, accounts, svc, launch };
}

describe('VkAdsUserStatsService', () => {
  it('refreshFor складывает цифры с user_id владельца', async () => {
    const { svc, stats, accounts } = setup(['u1'], { u1: vkClient(DATA) });
    expect(await svc.refreshFor('u1')).toEqual({ stored: 1 });
    const row = [...stats.values()][0];
    expect(row).toMatchObject({ user_id: 'u1', banner_id: 100, ad_plan_id: 10, shows: 1000, clicks: 50 });
    expect(Number(row.spent)).toBe(120.5);
    expect(accounts.markChecked).toHaveBeenCalledWith('u1', true, null);
  });

  it.each([
    ['429', new VkAdsError('unavailable', 429)],
    ['5xx', new VkAdsError('unavailable', 503)],
    ['таймаут', new VkAdsError('unavailable', null)],
  ])('%s от VK — unavailable, прежние строки на месте', async (_n, err) => {
    const ok = vkClient(DATA);
    const { svc, stats, meta, accounts } = setup(['u1'], { u1: ok });
    await svc.refreshFor('u1');
    const before = JSON.stringify([...stats.values()]) + JSON.stringify([...meta.values()]);
    (svc as any).makeClient = () => vkClient(err);
    expect(await svc.refreshFor('u1')).toEqual({ error: 'unavailable' });
    expect(JSON.stringify([...stats.values()]) + JSON.stringify([...meta.values()])).toBe(before);
    expect(accounts.markChecked).toHaveBeenLastCalledWith('u1', false, 'unavailable');
  });

  it('отключение сбрасывает память о сбое: после повторного подключения первый сбой снова виден в журнале', async () => {
    const { svc, accounts } = setup(['u1'], { u1: vkClient(new VkAdsError('bad_key', 401)) });
    await svc.refreshFor('u1');
    accounts.credsFor.mockResolvedValueOnce(null as any); // кабинет отключён между тиками
    expect(await svc.refreshFor('u1')).toEqual({ stored: 0 });
    await svc.refreshFor('u1'); // подключил снова, ключи снова плохие
    expect((svc as any).log.warn).toHaveBeenCalledTimes(2);
  });

  it('отказ по сохранённым ключам отмечается в строке: markChecked(false, причина)', async () => {
    const { svc, accounts } = setup(['u1'], { u1: vkClient(new VkAdsError('bad_key', 401)) });
    expect(await svc.refreshFor('u1')).toEqual({ error: 'bad_key' });
    expect(accounts.markChecked).toHaveBeenCalledWith('u1', false, 'bad_key');
  });

  it('нет строки подключения (forget между списком и обходом) — не падает, ничего не пишет', async () => {
    const { svc, accounts, stats } = setup(['u1'], { u1: vkClient(DATA) });
    accounts.credsFor.mockResolvedValueOnce(null as any);
    expect(await svc.refreshFor('u1')).toEqual({ stored: 0 });
    expect(stats.size).toBe(0);
    expect(accounts.markChecked).not.toHaveBeenCalled();
  });

  it('любая иная ошибка (не VkAdsError) — unavailable, без текста наружу', async () => {
    const { svc } = setup(['u1'], { u1: vkClient(new Error('client_secret=LEAK')) });
    expect(await svc.refreshFor('u1')).toEqual({ error: 'unavailable' });
    expect(JSON.stringify((svc as any).log.warn.mock.calls)).not.toContain('LEAK');
  });

  it('часовой тик с двумя подключёнными: сбой первого не мешает второму', async () => {
    const { svc, stats } = setup(['u1', 'u2'], {
      u1: vkClient(new VkAdsError('unavailable', 500)),
      u2: vkClient(DATA),
    });
    await expect(svc.hourly()).resolves.toBeUndefined();
    expect([...stats.values()].map((r) => r.user_id)).toEqual(['u2']);
  });

  it('тик не падает, даже если connectedUserIds или credsFor бросают', async () => {
    const { svc, accounts } = setup(['u1', 'u2'], { u2: vkClient(DATA) });
    accounts.credsFor.mockRejectedValueOnce(new Error('decrypt'));
    await expect(svc.hourly()).resolves.toBeUndefined();
    accounts.connectedUserIds.mockRejectedValueOnce(new Error('db'));
    await expect(svc.hourly()).resolves.toBeUndefined();
  });

  it('повторный сбой с той же причиной не шумит в журнал', async () => {
    const { svc } = setup(['u1'], { u1: vkClient(new VkAdsError('unavailable', 429)) });
    await svc.refreshFor('u1'); await svc.refreshFor('u1'); await svc.refreshFor('u1');
    expect((svc as any).log.warn).toHaveBeenCalledTimes(1);
  });

  it('dashboardFor отдаёт только свои кампании', async () => {
    const { svc } = setup(['u1', 'u2'], {
      u1: vkClient(DATA),
      u2: vkClient({
        plans: [{ id: 20, name: 'Чужая', status: 'active' }],
        banners: [{ id: 200, name: 'Чужое', ad_plan_id: 20, status: 'active' }],
        stat: [{ id: 200, rows: [{ date: TODAY, base: { shows: 9, clicks: 9, spent: '999' } }] }],
      }),
    });
    await svc.refreshFor('u1'); await svc.refreshFor('u2');
    const d = await svc.dashboardFor('u1');
    expect(d.campaigns.map((c) => c.planId)).toEqual([10]);
    expect(JSON.stringify(d)).not.toContain('Чужая');
    expect(d.totals).toEqual({ shows: 1000, clicks: 50, spent: 120.5 });
  });

  it('состояния считаются правилами planState/bannerState: blocked = paused', async () => {
    const { svc } = setup(['u1'], { u1: vkClient({
      plans: [{ id: 1, name: 'P', status: 'blocked' }, { id: 2, name: 'Q', status: 'active', date_end: '2000-01-01' }],
      banners: [{ id: 5, ad_plan_id: 1, name: 'B', status: 'active', moderation_status: 'pending' }],
      stat: [],
    }) });
    await svc.refreshFor('u1');
    const d = await svc.dashboardFor('u1');
    expect(d.campaigns.find((c) => c.planId === 1)!.state).toBe('paused');
    expect(d.campaigns.find((c) => c.planId === 2)!.state).toBe('finished');
    expect(d.campaigns.find((c) => c.planId === 1)!.banners[0].state).toBe('moderation');
  });

  it('ctr и cpc считаются; при нуле показов/кликов — null', async () => {
    const { svc } = setup(['u1'], { u1: vkClient(DATA) });
    await svc.refreshFor('u1');
    const c = (await svc.dashboardFor('u1')).campaigns[0];
    expect(c.ctr).toBe(5);
    expect(c.cpc).toBe(2.41);
    const e = setup(['u1'], { u1: vkClient({ plans: DATA.plans, banners: DATA.banners, stat: [] }) });
    await e.svc.refreshFor('u1');
    const z = (await e.svc.dashboardFor('u1')).campaigns[0];
    expect([z.ctr, z.cpc, z.shows]).toEqual([null, null, 0]);
  });

  it('пустой кабинет — campaigns:[] и updatedAt:null, без падения', async () => {
    const { svc } = setup(['u1'], { u1: vkClient({}) });
    expect(await svc.dashboardFor('u1')).toEqual({ campaigns: [], unassignedBanners: [], totals: { shows: 0, clicks: 0, spent: 0 }, updatedAt: null });
    await svc.refreshFor('u1');
    expect((await svc.dashboardFor('u1')).campaigns).toEqual([]);
  });

  describe('защита от стирания и потери', () => {
    const queries = (pg: any, marker: string) =>
      pg.query.mock.calls.filter((c: any[]) => c[0].includes(`vk-user-stats:${marker}`));

    it('200 без items (страница шлюза, {error}) — unavailable, метаданные целы', async () => {
      const { svc, meta, pg } = setup(['u1'], { u1: vkClient(DATA) });
      await svc.refreshFor('u1');
      const before = meta.size;
      expect(before).toBe(2);
      for (const raw of [{ error: 'gateway' }, '<html>', null]) {
        (svc as any).makeClient = () => vkClient({ raw });
        expect(await svc.refreshFor('u1')).toEqual({ error: 'unavailable' });
      }
      expect(meta.size).toBe(before);
      expect(queries(pg, 'prune-meta')).toHaveLength(1); // только от первого, удачного прохода
    });

    it('кампании пусты, а объявления есть — prune не зовётся, строки кампаний на месте', async () => {
      const { svc, meta, pg } = setup(['u1'], { u1: vkClient(DATA) });
      await svc.refreshFor('u1');
      (svc as any).makeClient = () => vkClient({ plans: [], banners: DATA.banners, stat: DATA.stat });
      await svc.refreshFor('u1');
      expect([...meta.values()].filter((m) => m.kind === 'plan')).toHaveLength(1);
      expect(queries(pg, 'prune-meta')).toHaveLength(1);
    });

    it('prune идёт ПОСЛЕ upsert-stats; упавшая запись статистики не доходит до prune', async () => {
      const { svc, pg } = setup(['u1'], { u1: vkClient(DATA) });
      await svc.refreshFor('u1');
      const order = pg.query.mock.calls.map((c: any[]) => /vk-user-stats:([a-z-]+)/.exec(c[0])![1]);
      expect(order.indexOf('upsert-stats')).toBeLessThan(order.indexOf('prune-meta'));

      const g = setup(['u1'], { u1: vkClient(DATA) });
      const orig = g.pg.query.getMockImplementation()!;
      g.pg.query.mockImplementation(async (sql: string, p?: any[]) => {
        if (sql.includes('vk-user-stats:upsert-stats')) throw new Error('db');
        return orig(sql, p);
      });
      expect(await g.svc.refreshFor('u1')).toEqual({ error: 'unavailable' });
      expect(queries(g.pg, 'prune-meta')).toHaveLength(0);
    });

    it('второй одновременный проход не начинается: лок занят — VK не трогаем', async () => {
      const client = vkClient(DATA);
      const { svc, lockState, accounts } = setup(['u1'], { u1: client });
      lockState.held = true; // «другой процесс PM2» уже обходит
      await svc.hourly();
      expect(accounts.connectedUserIds).not.toHaveBeenCalled();
      expect(client.get).not.toHaveBeenCalled();
      lockState.held = false;
      await svc.hourly();
      expect(client.get).toHaveBeenCalled();
      expect(lockState.held).toBe(false); // лок снят и после обхода
    });

    it('лок снимается и когда обход падает', async () => {
      const { svc, lockState, accounts } = setup(['u1']);
      accounts.connectedUserIds.mockRejectedValueOnce(new Error('db'));
      await svc.hourly();
      expect(lockState.held).toBe(false);
    });

    it('баннер без кампании виден в unassignedBanners, итоги сходятся с суммой строк', async () => {
      const { svc } = setup(['u1'], { u1: vkClient({
        plans: DATA.plans,
        banners: [...DATA.banners!, { id: 101, name: 'Сирота', ad_plan_id: 99, status: 'active' }],
        stat: [
          ...DATA.stat!,
          { id: 101, rows: [{ date: TODAY, base: { shows: '10', clicks: '1', spent: '7.25' } }] },
        ],
      }) });
      await svc.refreshFor('u1');
      const d = await svc.dashboardFor('u1');
      expect(d.unassignedBanners).toEqual([expect.objectContaining({ bannerId: 101, spent: 7.25 })]);
      expect(d.totals).toEqual({ shows: 1010, clicks: 51, spent: 127.75 });
      const rows = d.campaigns.reduce((a, c) => a + c.spent, 0) + d.unassignedBanners.reduce((a, b) => a + b.spent, 0);
      expect(Math.round(rows * 100)).toBe(Math.round(d.totals.spent * 100));
    });

    it('сбой расшифровки ключей — bad_key («подключите заново»), а не «VK не отвечает»', async () => {
      const { svc, accounts } = setup(['u1']);
      accounts.credsFor.mockRejectedValueOnce(new VkAdsDecryptError());
      expect(await svc.refreshFor('u1')).toEqual({ error: 'bad_key' });
      expect(accounts.markChecked).toHaveBeenCalledWith('u1', false, 'bad_key');
      expect((svc as any).log.warn).toHaveBeenCalledTimes(1);
    });

    it('иной сбой credsFor (например, база) — по-прежнему unavailable: ключи тут ни при чём', async () => {
      const { svc, accounts } = setup(['u1']);
      accounts.credsFor.mockRejectedValueOnce(new Error('connection reset'));
      expect(await svc.refreshFor('u1')).toEqual({ error: 'unavailable' });
      expect(accounts.markChecked).toHaveBeenCalledWith('u1', false, 'unavailable');
    });

    describe('расход в неожиданном виде', () => {
      const withSpent = (spent: unknown) => ({
        ...DATA,
        stat: [{ id: 100, rows: [{ date: TODAY, base: { shows: '1', clicks: '1', spent } }] }],
      });

      it.each([['1 234,56'], ['1,234.56'], ['abc']])('«%s» — не молча ноль: warn в журнал', async (raw) => {
        const { svc } = setup(['u1'], { u1: vkClient(withSpent(raw)) });
        await svc.refreshFor('u1');
        const warns = (svc as any).log.warn.mock.calls.map((c: any[]) => String(c[0]));
        expect(warns.some((w: string) => /spent|расход/i.test(w))).toBe(true);
      });

      it.each([['120.50'], ['0'], ['0.00'], [''], [null], [undefined], [7.25]])('«%s» — штатное значение, без warn', async (raw) => {
        const { svc } = setup(['u1'], { u1: vkClient(withSpent(raw)) });
        await svc.refreshFor('u1');
        expect((svc as any).log.warn).not.toHaveBeenCalled();
      });
    });
  });
});

// Состояния кампаний сверяет тот же часовой проход: своего опроса VK заводить
// нельзя — лимиты обращений общие на кабинет (§12 спеки).
describe('сверка состояний кампаний в том же проходе', () => {
  it('refreshFor зовёт сверку тем же клиентом, что и статистику', async () => {
    const client = vkClient(DATA);
    const { svc, launch } = setup(['u1'], { u1: client });

    await svc.refreshFor('u1');

    expect(launch.syncStates).toHaveBeenCalledTimes(1);
    expect(launch.syncStates.mock.calls[0][0]).toBe('u1');
    expect(launch.syncStates.mock.calls[0][1]).toBe(client);
  });

  it('упавшая сверка не роняет статистику: цифры уже сохранены', async () => {
    const { svc, launch, stats } = setup(['u1'], { u1: vkClient(DATA) });
    launch.syncStates.mockRejectedValueOnce(new Error('сверка упала'));

    await expect(svc.refreshFor('u1')).resolves.toEqual({ stored: 1 });
    expect([...stats.values()]).toHaveLength(1);
  });

  it('без подключённого кабинета сверка не зовётся вовсе', async () => {
    const { svc, launch, accounts } = setup(['u1'], {});
    accounts.credsFor.mockResolvedValueOnce(null as any);

    await svc.refreshFor('u1');

    expect(launch.syncStates).not.toHaveBeenCalled();
  });
});
