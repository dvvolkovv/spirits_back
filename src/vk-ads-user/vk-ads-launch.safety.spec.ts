/**
 * Находки рецензии ветки (18.12.2026). Каждый сценарий — путь, на котором
 * человеку говорили одно, а с его деньгами происходило другое.
 */
import { VkAdsLaunchService } from './vk-ads-launch.service';
import { VkAdsError } from './vk-ads.client';
import type { AdDraft } from './vk-ad-draft.service';

jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn(async () => ({ data: Buffer.from('jpeg') })) } }));

const draft = (over: Partial<AdDraft> = {}): AdDraft => ({
  id: 'd1', userId: 'u1', state: 'launching', objective: 'site', title: 'Акция',
  targetUrl: 'https://example.ru/', amountRub: 3000, dateStart: '2026-12-20', dateEnd: '2026-12-27',
  geoRegions: [188], ageFrom: 25, ageTo: 45, sex: 'any', headline: 'Заголовок', body: 'Текст', cta: 'learnMore',
  creatives: [{ url: 'https://my.linkeon.io/static/a.jpg' }], version: 2, confirmedVersion: 2,
  confirmedAmountRub: 3000, confirmedAt: '2026-12-18T10:00:00.000Z',
  vkPlanId: null, vkGroupId: null, vkBannerId: null, lastReason: null, updatedAt: null, ...over,
});

function fakeClient(over: any = {}) {
  let id = 100;
  return {
    upload: jest.fn(async () => ({ id: ++id })),
    registerUrl: jest.fn(async () => 9001),
    post: jest.fn(async () => ({ id: 48437212, campaigns: [{ id: 176253383 }] })),
    setStatus: jest.fn(async () => undefined),
    get: jest.fn(async () => ({ items: [{ id: 222438261 }] })),
    ...over,
  };
}

function fakeDrafts(current: AdDraft, over: any = {}) {
  const state = { ...current };
  return {
    state,
    get: jest.fn(async () => ({ ...state })),
    setVkIds: jest.fn(async (_i: string, ids: any) => {
      Object.assign(state, { vkPlanId: ids.planId ?? state.vkPlanId, vkGroupId: ids.groupId ?? state.vkGroupId, vkBannerId: ids.bannerId ?? state.vkBannerId });
    }),
    setState: jest.fn(async (_i: string, s: string, r?: string) => { state.state = s as any; state.lastReason = r ?? null; }),
    liveWithVkIds: jest.fn(async () => [{ ...state }]),
    ...over,
  } as any;
}

function make(client: any, drafts: any) {
  const svc = new VkAdsLaunchService({ credsFor: jest.fn(async () => ({ clientId: 'c', clientSecret: 's' })) } as any, drafts);
  (svc as any).clientFor = jest.fn(async () => client);
  svc.sleep = jest.fn(async () => undefined);
  svc.resize = jest.fn(async () => Buffer.from('x'));
  return svc;
}

/** Порядок вызовов setStatus: сначала объявление и группа, план — последним. */
const statusOrder = (client: any) => client.setStatus.mock.calls.map((c: any[]) => `${c[0]} ${c[1]}`);

describe('запуск не обгоняет остановку', () => {
  it('нажали «Остановить», пока шла сборка — кампания НЕ уходит в active', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft());
    // Человек нажал «Остановить» во второй вкладке: состояние перестало быть launching.
    drafts.get = jest.fn(async () => ({ ...drafts.state, state: 'stopping' }));

    await make(client, drafts).launch(draft());

    expect(statusOrder(client).some((s: string) => s.includes('ad_plans') && s.endsWith('active'))).toBe(false);
    expect(drafts.setState).toHaveBeenCalledWith('d1', 'stopped');
  });

  it('состояние не менялось — запуск идёт как обычно', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft());

    await make(client, drafts).launch(draft());

    expect(statusOrder(client)).toContain('/ad_plans/48437212.json active');
    expect(drafts.setState).toHaveBeenCalledWith('d1', 'running');
  });
});

describe('включается всё три уровня, план — последним', () => {
  it('объявление и группа переводятся в active раньше плана', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft())).launch(draft());

    const order = statusOrder(client);
    const plan = order.findIndex((s: string) => s.startsWith('/ad_plans/'));
    const group = order.findIndex((s: string) => s.startsWith('/campaigns/'));
    const banner = order.findIndex((s: string) => s.startsWith('/banners/'));
    expect(banner).toBeGreaterThanOrEqual(0);
    expect(group).toBeGreaterThanOrEqual(0);
    expect(plan).toBeGreaterThan(group);
    expect(plan).toBeGreaterThan(banner);
  });
});

describe('отказ запуска не оставляет кампанию крутиться втайне', () => {
  it('сбой на переводе плана — план гасится обратно, состояние failed', async () => {
    const calls: string[] = [];
    const client = fakeClient({
      setStatus: jest.fn(async (path: string, st: string) => {
        calls.push(`${path} ${st}`);
        if (path.startsWith('/ad_plans/') && st === 'active') throw new VkAdsError('unavailable', 500);
      }),
    });
    const drafts = fakeDrafts(draft());

    await expect(make(client, drafts).launch(draft())).rejects.toBeInstanceOf(VkAdsError);

    expect(calls).toContain('/ad_plans/48437212.json blocked');
    expect(drafts.setState).toHaveBeenCalledWith('d1', 'failed', 'unavailable');
  });

  it('погасить не удалось — состояние stopping, а не failed: кампания может крутиться', async () => {
    const client = fakeClient({ setStatus: jest.fn(async () => { throw new VkAdsError('unavailable', 500); }) });
    const drafts = fakeDrafts(draft());

    await expect(make(client, drafts).launch(draft())).rejects.toBeInstanceOf(VkAdsError);

    expect(drafts.setState).toHaveBeenCalledWith('d1', 'stopping', 'unavailable');
  });
});

describe('деньги', () => {
  it('без подтверждённой суммы запуск не идёт вовсе', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft({ confirmedAmountRub: null }));

    await expect(make(client, drafts).launch(draft({ confirmedAmountRub: null }))).rejects.toBeTruthy();

    expect(client.post).not.toHaveBeenCalled();
    expect(client.setStatus).not.toHaveBeenCalled();
  });
});

describe('остановка', () => {
  it('повторная остановка из stopping проходит, а не отвергается', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft({ state: 'stopping', vkPlanId: 48437212 }));

    await make(client, drafts).stop('u1', 'd1');

    expect(client.setStatus).toHaveBeenCalledWith('/ad_plans/48437212.json', 'blocked');
    expect(drafts.setState).toHaveBeenLastCalledWith('d1', 'stopped');
  });

  it('черновик, который никогда не запускали, остановить нельзя', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft({ state: 'draft' }));

    await expect(make(client, drafts).stop('u1', 'd1')).rejects.toBeTruthy();
    expect(drafts.setState).not.toHaveBeenCalled();
  });

  it('кампанию, оставшуюся в failed с планом в VK, остановить можно', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft({ state: 'failed', vkPlanId: 48437212 }));

    await make(client, drafts).stop('u1', 'd1');

    expect(client.setStatus).toHaveBeenCalledWith('/ad_plans/48437212.json', 'blocked');
  });
});

describe('часовая сверка', () => {
  it('не трогает кампанию, которая прямо сейчас собирается', async () => {
    const client = fakeClient({ get: jest.fn(async () => ({ items: [{ id: 48437212, status: 'blocked' }] })) });
    const drafts = fakeDrafts(draft({ state: 'launching', vkPlanId: 48437212 }));

    await make(client, drafts).syncStates('u1', client as any);

    expect(drafts.setState).not.toHaveBeenCalled();
  });

  it('кампанию в failed, которая на деле крутится, возвращает в running', async () => {
    const client = fakeClient({ get: jest.fn(async () => ({ items: [{ id: 48437212, status: 'active' }] })) });
    const drafts = fakeDrafts(draft({ state: 'failed', vkPlanId: 48437212 }));

    await make(client, drafts).syncStates('u1', client as any);

    expect(drafts.setState).toHaveBeenCalledWith('d1', 'running');
  });
});
