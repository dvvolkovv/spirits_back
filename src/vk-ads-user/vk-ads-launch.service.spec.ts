import { VkAdsLaunchService } from './vk-ads-launch.service';
import { VkAdsError } from './vk-ads.client';
import type { AdDraft } from './vk-ad-draft.service';

// default-импорт в сервисе: без __esModule мок приедет пустым объектом.
jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn(async () => ({ data: Buffer.from('jpeg-bytes') })) } }));

const draft = (over: Partial<AdDraft> = {}): AdDraft => ({
  id: 'd1',
  userId: 'u1',
  state: 'launching',
  objective: 'site',
  title: 'Весенняя акция',
  targetUrl: 'https://example.ru/',
  amountRub: 3000,
  dateStart: '2026-12-20',
  dateEnd: '2026-12-27',
  geoRegions: [188],
  ageFrom: 25,
  ageTo: 45,
  sex: 'female',
  headline: 'Косметолог рядом',
  body: 'Первая консультация',
  cta: 'learnMore',
  creatives: [{ url: 'https://my.linkeon.io/static/a.jpg' }],
  version: 2,
  confirmedVersion: 2,
  confirmedAmountRub: 3000,
  confirmedAt: '2026-12-18T10:00:00.000Z',
  vkPlanId: null,
  vkGroupId: null,
  vkBannerId: null,
  lastReason: null,
  updatedAt: null,
  ...over,
});

function fakeClient(over: any = {}) {
  let contentId = 100;
  return {
    upload: jest.fn(async () => ({ id: ++contentId })),
    registerUrl: jest.fn(async () => 9001),
    post: jest.fn(async () => ({ id: 48437212, campaigns: [{ id: 176253383 }] })),
    setStatus: jest.fn(async () => undefined),
    get: jest.fn(async () => ({ items: [] })),
    ...over,
  };
}

function fakeDrafts(current: AdDraft) {
  const state = { ...current };
  return {
    state,
    get: jest.fn(async () => ({ ...state })),
    setVkIds: jest.fn(async (_id: string, ids: any) => {
      Object.assign(state, {
        vkPlanId: ids.planId ?? state.vkPlanId,
        vkGroupId: ids.groupId ?? state.vkGroupId,
        vkBannerId: ids.bannerId ?? state.vkBannerId,
      });
    }),
    setState: jest.fn(async (_id: string, s: string, reason?: string) => {
      state.state = s as any;
      state.lastReason = reason ?? null;
    }),
    liveWithVkIds: jest.fn(async () => [{ ...state }]),
  } as any;
}

/** Сервис с поддельным клиентом: ключи и сам VK в этих тестах не участвуют. */
function make(client: any, drafts: any) {
  const accounts = { credsFor: jest.fn(async () => ({ clientId: 'c', clientSecret: 's' })) };
  const svc = new VkAdsLaunchService(accounts as any, drafts);
  (svc as any).clientFor = jest.fn(async () => client);
  svc.sleep = jest.fn(async () => undefined);
  // Настоящий sharp здесь не нужен: эти тесты про форму вызовов к VK, а не про
  // картинки. Точность размеров проверяется отдельно, на настоящем изображении.
  svc.resize = jest.fn(async () => Buffer.from('resized'));
  return svc;
}

describe('VkAdsLaunchService.launch', () => {
  it('всё создаётся на паузе, active ставится отдельным и последним вызовом', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft());
    await make(client, drafts).launch(draft());

    const body: any = client.post.mock.calls[0][1];
    expect(body.status).toBe('blocked');
    expect(body.campaigns[0].status).toBe('blocked');
    expect(body.campaigns[0].banners[0].status ?? 'blocked').toBe('blocked');
    expect(client.setStatus).toHaveBeenCalledWith('/ad_plans/48437212.json', 'active');
    // Запуск — последний вызов VK, после чтения созданного обратно.
    expect(client.setStatus.mock.invocationCallOrder[0]).toBeGreaterThan(client.post.mock.invocationCallOrder[0]);
  });

  it('budget_limit равен подтверждённой сумме, budget_limit_day не передаётся вовсе', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft())).launch(draft({ amountRub: 5000, confirmedAmountRub: 3000 }));

    const body: any = client.post.mock.calls[0][1];
    // Платим по подтверждённому, а не по тому, что в черновике могли переписать.
    expect(body.budget_limit).toBe(3000);
    expect(body).not.toHaveProperty('budget_limit_day');
    expect(JSON.stringify(body)).not.toContain('budget_limit_day');
  });

  it('кампания уходит с целью «сайт», пакетом 3232 и ставкой max_goals', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft())).launch(draft());

    const body: any = client.post.mock.calls[0][1];
    expect(body.objective).toBe('site_conversions');
    expect(body.campaigns[0].package_id).toBe(3232);
    expect(body.campaigns[0].autobidding_mode).toBe('max_goals');
    expect(body.campaigns[0].targetings.geo.regions).toEqual([188]);
    expect(body.campaigns[0].targetings.sex).toEqual(['female']);
  });

  it('ссылка уходит идентификатором, а не строкой', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft())).launch(draft());

    expect(client.registerUrl).toHaveBeenCalledWith('https://example.ru/');
    const banner: any = client.post.mock.calls[0][1].campaigns[0].banners[0];
    expect(banner.urls.primary).toEqual({ id: 9001 });
    expect(JSON.stringify(banner.urls)).not.toContain('https://example.ru/');
  });

  it('иконка 256x256 и макеты делаются из картинки сами, а не требуются от агента', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft())).launch(draft());

    // Три роли: иконка, горизонт, вертикаль — все из одного макета агента.
    expect(client.upload).toHaveBeenCalledTimes(3);
    const content: any = client.post.mock.calls[0][1].campaigns[0].banners[0].content;
    expect(Object.keys(content).sort()).toEqual(['icon_256x256', 'image_1080x607', 'image_607x1080']);
  });

  it('поле patterns не отправляется: VK выводит паттерн сам из набора ролей', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft())).launch(draft());

    expect(JSON.stringify(client.post.mock.calls[0][1])).not.toContain('patterns');
  });

  it('тексты уходят ролями VK и не длиннее дозволенного', async () => {
    const client = fakeClient();
    await make(client, fakeDrafts(draft({ headline: 'я'.repeat(60), body: 'б'.repeat(120) }))).launch(
      draft({ headline: 'я'.repeat(60), body: 'б'.repeat(120) }),
    );

    const tb: any = client.post.mock.calls[0][1].campaigns[0].banners[0].textblocks;
    expect(tb.title_40_vkads.text).toHaveLength(40);
    expect(tb.text_90.text).toHaveLength(90);
    expect(tb.cta_sites_full.text).toBe('learnMore');
  });

  it('между вызовами записи выдерживается пауза — лимит VK 4 в минуту', async () => {
    const client = fakeClient();
    const svc = make(client, fakeDrafts(draft()));
    await svc.launch(draft());

    expect(svc.sleep).toHaveBeenCalled();
    expect((svc.sleep as jest.Mock).mock.calls.every(([ms]: any[]) => ms >= 1000)).toBe(true);
  });

  it('повторный launch не создаёт второй кампании: идентификаторы уже в черновике', async () => {
    const client = fakeClient();
    const d = draft({ vkPlanId: 48437212, vkGroupId: 176253383, vkBannerId: 222438261 });
    await make(client, fakeDrafts(d)).launch(d);

    expect(client.post).not.toHaveBeenCalled();
    expect(client.upload).not.toHaveBeenCalled();
    expect(client.setStatus).toHaveBeenCalledWith('/ad_plans/48437212.json', 'active');
  });

  it('отказ VK на середине оставляет failed и человеческую причину, без active', async () => {
    const client = fakeClient({ post: jest.fn(async () => { throw new VkAdsError('no_money', 400); }) });
    const drafts = fakeDrafts(draft());

    await expect(make(client, drafts).launch(draft())).rejects.toBeInstanceOf(VkAdsError);

    expect(client.setStatus).not.toHaveBeenCalled();
    expect(drafts.setState).toHaveBeenCalledWith('d1', 'failed', 'no_money');
  });

  // Сценарий «создали план, но не смогли запустить» разобран подробнее в
  // vk-ads-launch.safety.spec.ts: там же проверено, что план гасится обратно.

  it('успех переводит черновик в running', async () => {
    const drafts = fakeDrafts(draft());
    await make(fakeClient(), drafts).launch(draft());

    expect(drafts.setState).toHaveBeenCalledWith('d1', 'running');
  });
});

describe('VkAdsLaunchService.stop', () => {
  it('переводит в stopping, и только ответ VK — в stopped', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212 }));

    await make(client, drafts).stop('u1', 'd1');

    expect(drafts.setState.mock.calls.map((c: any[]) => c[1])).toEqual(['stopping', 'stopped']);
    expect(client.setStatus).toHaveBeenCalledWith('/ad_plans/48437212.json', 'blocked');
  });

  it('VK не ответил — состояние остаётся stopping, человеку не говорится «остановлено»', async () => {
    const client = fakeClient({ setStatus: jest.fn(async () => { throw new VkAdsError('unavailable', 503); }) });
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212 }));

    await expect(make(client, drafts).stop('u1', 'd1')).rejects.toBeInstanceOf(VkAdsError);

    expect(drafts.setState.mock.calls.map((c: any[]) => c[1])).toEqual(['stopping']);
  });

  it('чужой черновик не останавливается', async () => {
    const client = fakeClient();
    const drafts = fakeDrafts(draft());
    drafts.get = jest.fn(async () => null);

    await expect(make(client, drafts).stop('u2', 'd1')).rejects.toThrow();
    expect(client.setStatus).not.toHaveBeenCalled();
  });
});

describe('запуск и остановка называют номер кампании в VK', () => {
  // Кабинет отмечает этой кампании новое состояние сразу, не дожидаясь часового
  // тика. Без номера плана отмечать было бы нечего.
  it('launch возвращает номер созданного плана', async () => {
    const d = draft();
    const drafts = fakeDrafts(d);
    expect(await make(fakeClient(), drafts).launch(d)).toBe(48437212);
  });

  it('stop возвращает номер остановленного плана', async () => {
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212 }));
    expect(await make(fakeClient(), drafts).stop('u1', 'd1')).toBe(48437212);
  });

  it('кампании в VK не было — stop возвращает null, отмечать нечего', async () => {
    const drafts = fakeDrafts(draft({ state: 'failed', vkPlanId: null }));
    expect(await make(fakeClient(), drafts).stop('u1', 'd1')).toBeNull();
  });
});

describe('VkAdsLaunchService.syncStates', () => {
  it('снимает в stopped кампанию, остановленную в самом VK', async () => {
    const client = fakeClient({
      get: jest.fn(async (p: string) =>
        p.includes('ad_plans')
          ? { items: [{ id: 48437212, status: 'blocked', delivery: 'not_delivering' }] }
          : { items: [] },
      ),
    });
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212 }));

    await make(client, drafts).syncStates('u1', client as any);

    expect(drafts.setState).toHaveBeenCalledWith('d1', 'stopped');
  });

  it('переводит в rejected объявление, забракованное модерацией', async () => {
    const client = fakeClient({
      get: jest.fn(async (p: string) =>
        p.includes('ad_plans')
          ? { items: [{ id: 48437212, status: 'active', delivery: 'not_delivering' }] }
          : { items: [{ id: 222438261, moderation_status: 'banned' }] },
      ),
    });
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212, vkBannerId: 222438261 }));

    await make(client, drafts).syncStates('u1', client as any);

    expect(drafts.setState).toHaveBeenCalledWith('d1', 'rejected', 'moderation');
  });

  it('идущая кампания остаётся running и состояние зря не переписывается', async () => {
    const client = fakeClient({
      get: jest.fn(async (p: string) =>
        p.includes('ad_plans')
          ? { items: [{ id: 48437212, status: 'active', delivery: 'delivering' }] }
          : { items: [{ id: 222438261, moderation_status: 'allowed' }] },
      ),
    });
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212, vkBannerId: 222438261 }));

    await make(client, drafts).syncStates('u1', client as any);

    expect(drafts.setState).not.toHaveBeenCalled();
  });

  it('VK не ответил — состояния не трогаются вовсе', async () => {
    const client = fakeClient({ get: jest.fn(async () => { throw new VkAdsError('unavailable', 500); }) });
    const drafts = fakeDrafts(draft({ state: 'running', vkPlanId: 48437212 }));

    await make(client, drafts).syncStates('u1', client as any);

    expect(drafts.setState).not.toHaveBeenCalled();
  });
});

describe('VkAdsLaunchService.resize (настоящий sharp)', () => {
  it('делает ровно тот размер, которого требует роль VK', async () => {
    const sharp = require('sharp');
    const src = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#4488cc' } })
      .jpeg()
      .toBuffer();
    const svc = new VkAdsLaunchService({} as any, {} as any);

    for (const [w, h] of [[256, 256], [1080, 607], [607, 1080]] as const) {
      const out = await svc.resize(src, w, h);
      const meta = await sharp(out).metadata();
      expect([meta.width, meta.height]).toEqual([w, h]);
    }
  });
});
