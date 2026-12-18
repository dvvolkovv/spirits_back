import 'reflect-metadata';
import { BadRequestException, ConflictException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { VkAdsUserController } from './vk-ads-user.controller';
import { VkAdDraftConflictError, type AdDraft } from './vk-ad-draft.service';

jest.mock('./vk-ads.client', () => ({
  VkAdsClient: jest.fn().mockImplementation(() => ({ verify: jest.fn() })),
  toFailureReason: (r: string) => r,
}));

const U = { userId: 'user-1' };
/** Настоящий uuid: кривой id кабинет теперь отвергает 404, не доходя до базы. */
const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const draft = (over: Partial<AdDraft> = {}): AdDraft => ({
  id: ID,
  userId: 'user-1',
  state: 'awaiting',
  objective: 'site',
  title: 'Акция',
  targetUrl: 'https://example.ru/',
  amountRub: 3000,
  dateStart: '2026-12-20',
  dateEnd: '2026-12-27',
  geoRegions: [188],
  ageFrom: 25,
  ageTo: 45,
  sex: 'any',
  headline: 'Заголовок',
  body: 'Текст',
  cta: 'learnMore',
  creatives: [{ url: 'https://my.linkeon.io/static/a.jpg' }],
  version: 2,
  confirmedVersion: null,
  confirmedAmountRub: null,
  confirmedAt: null,
  vkPlanId: null,
  vkGroupId: null,
  vkBannerId: null,
  lastReason: null,
  updatedAt: '2026-12-18T10:00:00.000Z',
  ...over,
});

function make(over: any = {}) {
  const drafts = {
    list: jest.fn(async () => [draft()]),
    get: jest.fn(async () => draft()),
    confirm: jest.fn(async () => draft({ state: 'launching', confirmedVersion: 2, confirmedAmountRub: 3000 })),
    missingFields: jest.fn(() => []),
    setState: jest.fn(async () => undefined),
    purgeForUser: jest.fn(async () => undefined),
    remove: jest.fn(async () => true),
    ...over.drafts,
  };
  const launch = { launch: jest.fn(async () => undefined), stop: jest.fn(async () => undefined), ...over.launch };
  const accounts = { statusFor: jest.fn(async () => ({ connected: true, cabinetName: 'К', checkedAt: null, lastReason: null })) };
  const stats = { dashboardFor: jest.fn(async () => ({})) };
  const ctrl = new VkAdsUserController(accounts as any, stats as any, drafts as any, launch as any);
  return { ctrl, drafts, launch, accounts };
}

describe('ручки черновиков: адреса', () => {
  it('пять ручек на своих адресах и методах', () => {
    const proto: any = VkAdsUserController.prototype;
    const at = (m: string) => [Reflect.getMetadata(METHOD_METADATA, proto[m]), Reflect.getMetadata(PATH_METADATA, proto[m])];

    expect(at('listDrafts')).toEqual([RequestMethod.GET, 'drafts']);
    expect(at('getDraft')).toEqual([RequestMethod.GET, 'drafts/:id']);
    expect(at('launchDraft')).toEqual([RequestMethod.POST, 'drafts/:id/launch']);
    expect(at('stopDraft')).toEqual([RequestMethod.POST, 'drafts/:id/stop']);
    expect(at('deleteDraft')).toEqual([RequestMethod.DELETE, 'drafts/:id']);
  });
});

describe('POST drafts/:id/launch — серверный заслон', () => {
  it('без version и суммы — 400, кампания не создаётся', async () => {
    const { ctrl, drafts, launch } = make();

    await expect(ctrl.launchDraft(U, ID, {} as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(drafts.confirm).not.toHaveBeenCalled();
    expect(launch.launch).not.toHaveBeenCalled();
  });

  it('сумма строкой или дробью — 400: подтверждают рубли, а не что угодно', async () => {
    const { ctrl, launch } = make();

    for (const amountRub of ['3000', 3000.5, -1, 0, null]) {
      await expect(ctrl.launchDraft(U, ID, { version: 2, amountRub } as any)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(launch.launch).not.toHaveBeenCalled();
  });

  it('устаревшая version — 409 «черновик изменился», кампания не создаётся', async () => {
    const { ctrl, launch } = make({ drafts: { confirm: jest.fn(async () => { throw new VkAdDraftConflictError(); }) } });

    await expect(ctrl.launchDraft(U, ID, { version: 1, amountRub: 3000 })).rejects.toBeInstanceOf(ConflictException);
    expect(launch.launch).not.toHaveBeenCalled();
  });

  it('подтверждение идёт от пользователя из токена и ровно с тем, что прислал экран', async () => {
    const { ctrl, drafts, launch } = make();

    await ctrl.launchDraft(U, ID, { version: 2, amountRub: 3000 });

    expect(drafts.confirm).toHaveBeenCalledWith('user-1', ID, 2, 3000);
    expect(launch.launch).toHaveBeenCalledTimes(1);
  });

  it('чужой черновик — 409 и чужая кампания не трогается', async () => {
    const { ctrl, launch } = make({ drafts: { confirm: jest.fn(async () => { throw new VkAdDraftConflictError(); }) } });

    await expect(ctrl.launchDraft({ userId: 'other' }, ID, { version: 2, amountRub: 3000 })).rejects.toBeInstanceOf(ConflictException);
    expect(launch.launch).not.toHaveBeenCalled();
  });

  it('второе нажатие подряд не создаёт вторую кампанию: confirm пропускает один раз', async () => {
    let first = true;
    const confirm = jest.fn(async () => {
      if (!first) throw new VkAdDraftConflictError();
      first = false;
      return draft({ state: 'launching', confirmedVersion: 2, confirmedAmountRub: 3000 });
    });
    const { ctrl, launch } = make({ drafts: { confirm } });

    await ctrl.launchDraft(U, ID, { version: 2, amountRub: 3000 });
    await expect(ctrl.launchDraft(U, ID, { version: 2, amountRub: 3000 })).rejects.toBeInstanceOf(ConflictException);

    expect(launch.launch).toHaveBeenCalledTimes(1);
  });

  it('отказ VK объясняется человеческой фразой, а не кодом', async () => {
    const { ctrl } = make({ launch: { launch: jest.fn(async () => { const e: any = new Error('x'); e.name = 'VkAdsError'; e.reason = 'no_money'; throw e; }) } });

    const e: any = await ctrl.launchDraft(U, ID, { version: 2, amountRub: 3000 }).catch((x: any) => x);
    expect(String(e?.response?.message ?? e?.message)).toMatch(/денег|баланс|пополн/i);
  });
});

describe('POST drafts/:id/stop', () => {
  it('останавливает свою кампанию', async () => {
    const { ctrl, launch } = make();
    await ctrl.stopDraft(U, ID);
    expect(launch.stop).toHaveBeenCalledWith('user-1', ID);
  });

  it('чужая кампания — 404', async () => {
    const { ctrl } = make({ launch: { stop: jest.fn(async () => { throw new NotFoundException(); }) } });
    await expect(ctrl.stopDraft({ userId: 'other' }, ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('чтение черновиков', () => {
  it('в ответе нет ни ключей, ни user_id', async () => {
    const { ctrl } = make();

    const list: any = await ctrl.listDrafts(U);
    const one: any = await ctrl.getDraft(U, ID);

    const dump = JSON.stringify(list) + JSON.stringify(one);
    expect(dump).not.toMatch(/clientSecret|client_secret|userId|user_id/);
    expect(list.drafts[0].amountRub).toBe(3000);
    expect(one.version).toBe(2);
  });

  it('несуществующий и чужой — одинаковые 404', async () => {
    const { ctrl } = make({ drafts: { get: jest.fn(async () => null) } });
    await expect(ctrl.getDraft(U, ID)).rejects.toBeInstanceOf(NotFoundException);
    // Кривой id — тот же 404, и до базы он не доходит.
    await expect(ctrl.getDraft(U, 'не-uuid')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('DELETE drafts/:id', () => {
  it('идущую кампанию удалить нельзя — сначала остановить', async () => {
    const { ctrl, drafts } = make({ drafts: { get: jest.fn(async () => draft({ state: 'running', vkPlanId: 1 })) } });

    await expect(ctrl.deleteDraft(U, ID)).rejects.toBeInstanceOf(ConflictException);
    expect(drafts.remove).not.toHaveBeenCalled();
  });

  it('остановленную — можно', async () => {
    const { ctrl, drafts } = make({ drafts: { get: jest.fn(async () => draft({ state: 'stopped' })) } });

    await ctrl.deleteDraft(U, ID);

    expect(drafts.remove).toHaveBeenCalledWith('user-1', ID);
  });
});
