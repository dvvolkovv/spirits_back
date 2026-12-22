// Экран не должен отставать от собственного действия человека.
//
// Состояния кампаний в сводке приходят из часового тика, поэтому после
// «Остановить» кабинет ещё час показывал «Идёт показ»: человек нажал кнопку,
// получил подтверждение — и видел, что реклама идёт. Здесь закреплено обратное:
// как только VK подтвердил остановку (или запуск), строка сводки меняется сразу.
import 'reflect-metadata';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';
import { VkAdsUserController } from './vk-ads-user.controller';
import type { AdDraft } from './vk-ad-draft.service';

type MetaRow = { user_id: string; kind: string; id: number; state: string };

/**
 * Поддельный pg по образцу vk-ads-user-stats.service.spec.ts: запрос узнаётся по
 * именованной метке, а `user_id = $1` применяется, только если он есть в тексте
 * SQL, — снятая проверка владельца тут же краснит тест.
 */
function fakePg(rows: MetaRow[]) {
  const query = jest.fn(async (sql: string, p: any[] = []) => {
    const marker = /vk-user-stats:([a-z-]+)/.exec(sql)?.[1];
    if (marker !== 'mark-own-action') throw new Error(`fakePg: неизвестный запрос ${sql.slice(0, 60)}`);
    const scoped = /user_id\s*=\s*\$1/.test(sql);
    const [uid, planId, state] = p;
    let touched = 0;
    for (const r of rows) {
      if (scoped && r.user_id !== uid) continue;
      if (r.kind !== 'plan' || r.id !== Number(planId)) continue;
      r.state = state;
      touched++;
    }
    return { rows: [], rowCount: touched };
  });
  return { query } as any;
}

function statsSvc(rows: MetaRow[]) {
  const svc = new VkAdsUserStatsService(fakePg(rows), {} as any, {} as any);
  (svc as any).log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  return svc;
}

describe('VkAdsUserStatsService.markOwnAction', () => {
  it('своя кампания встаёт на паузу сразу, чужая с тем же номером не трогается', async () => {
    const rows: MetaRow[] = [
      { user_id: 'u1', kind: 'plan', id: 10, state: 'delivering' },
      { user_id: 'u2', kind: 'plan', id: 10, state: 'delivering' },
    ];
    await statsSvc(rows).markOwnAction('u1', 10, 'paused');
    expect(rows.find((r) => r.user_id === 'u1')!.state).toBe('paused');
    expect(rows.find((r) => r.user_id === 'u2')!.state).toBe('delivering');
  });

  it('запуск показывает «включена, показов нет», а не вчерашнюю паузу', async () => {
    const rows: MetaRow[] = [{ user_id: 'u1', kind: 'plan', id: 10, state: 'paused' }];
    await statsSvc(rows).markOwnAction('u1', 10, 'active_idle');
    expect(rows[0].state).toBe('active_idle');
  });

  it('объявления кампании не трогаются: в VK мы гасим план, а не их', async () => {
    const rows: MetaRow[] = [
      { user_id: 'u1', kind: 'plan', id: 10, state: 'delivering' },
      { user_id: 'u1', kind: 'banner', id: 10, state: 'delivering' },
    ];
    await statsSvc(rows).markOwnAction('u1', 10, 'paused');
    expect(rows.find((r) => r.kind === 'banner')!.state).toBe('delivering');
  });

  it('кампании ещё нет в сводке (тик не успел) — молча ничего', async () => {
    await expect(statsSvc([]).markOwnAction('u1', 10, 'paused')).resolves.toBeUndefined();
  });
});

const U = { userId: 'user-1' };
const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const draft = (over: Partial<AdDraft> = {}): AdDraft => ({
  id: ID, userId: 'user-1', state: 'awaiting', objective: 'site', title: 'Акция',
  targetUrl: 'https://example.ru/', amountRub: 3000, dateStart: '2026-12-20', dateEnd: '2026-12-27',
  geoRegions: [188], ageFrom: 25, ageTo: 45, sex: 'any', headline: 'З', body: 'Т', cta: 'learnMore',
  creatives: [{ url: 'https://my.linkeon.io/static/a.jpg' }], version: 2, confirmedVersion: null,
  confirmedAmountRub: null, confirmedAt: null, vkPlanId: null, vkGroupId: null, vkBannerId: null,
  lastReason: null, updatedAt: '2026-12-18T10:00:00.000Z', ...over,
});

function ctrlWith(over: any = {}) {
  const drafts = {
    get: jest.fn(async () => draft({ state: 'running', vkPlanId: 777 })),
    confirm: jest.fn(async () => draft({ state: 'launching', confirmedVersion: 2, confirmedAmountRub: 3000 })),
    missingFields: jest.fn(() => []),
    ...over.drafts,
  };
  const launch = {
    launch: jest.fn(async () => 777),
    stop: jest.fn(async () => 777),
    ...over.launch,
  };
  const stats = { dashboardFor: jest.fn(async () => ({})), markOwnAction: jest.fn(async () => undefined), ...over.stats };
  const accounts = { statusFor: jest.fn(async () => ({ connected: true })) };
  const ctrl = new VkAdsUserController(accounts as any, stats as any, drafts as any, launch as any);
  (ctrl as any).log = { warn: jest.fn() };
  return { ctrl, drafts, launch, stats };
}

describe('экран не отстаёт от собственного действия', () => {
  it('после «Остановить» строка сводки сразу «на паузе»', async () => {
    const { ctrl, stats } = ctrlWith();
    expect(await ctrl.stopDraft(U, ID)).toEqual({ state: 'stopped' });
    expect(stats.markOwnAction).toHaveBeenCalledWith('user-1', 777, 'paused');
  });

  it('после запуска — «включена, показов нет», а не прежнее состояние', async () => {
    const { ctrl, stats } = ctrlWith();
    expect(await ctrl.launchDraft(U, ID, { version: 2, amountRub: 3000 })).toEqual({ state: 'running' });
    expect(stats.markOwnAction).toHaveBeenCalledWith('user-1', 777, 'active_idle');
  });

  it('кампании в VK не было — отмечать нечего', async () => {
    const { ctrl, stats } = ctrlWith({ launch: { stop: jest.fn(async () => null) } });
    await ctrl.stopDraft(U, ID);
    expect(stats.markOwnAction).not.toHaveBeenCalled();
  });

  it('отметка — украшение: её сбой не ломает ответ человеку', async () => {
    const { ctrl } = ctrlWith({ stats: { markOwnAction: jest.fn(async () => { throw new Error('база молчит'); }) } });
    await expect(ctrl.stopDraft(U, ID)).resolves.toEqual({ state: 'stopped' });
  });
});
