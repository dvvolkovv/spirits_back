import { CHAT_TOOLS, ChatToolsService } from './chat-tools';

/** Черновик, который отдаёт поддельный сервис: правки копятся в нём. */
function fakeDrafts(initial: any = {}) {
  const state: any = {
    id: 'd1',
    userId: 'u1',
    state: 'draft',
    objective: 'site',
    title: null,
    targetUrl: null,
    amountRub: null,
    dateStart: null,
    dateEnd: null,
    geoRegions: [],
    ageFrom: null,
    ageTo: null,
    sex: null,
    headline: null,
    body: null,
    cta: null,
    creatives: [],
    version: 1,
    confirmedVersion: null,
    confirmedAmountRub: null,
    confirmedAt: null,
    vkPlanId: null,
    vkGroupId: null,
    vkBannerId: null,
    lastReason: null,
    updatedAt: null,
    ...initial,
  };
  return {
    state,
    upsert: jest.fn(async (_u: string, patch: any) => {
      Object.assign(state, patch);
      state.version += 1;
      return { ...state };
    }),
    list: jest.fn(async () => [{ ...state }]),
    editableFor: jest.fn(async () => ({ ...state })),
    get: jest.fn(async () => ({ ...state })),
    submit: jest.fn(async () => ({ ...state, state: 'awaiting' })),
    missingFields: jest.fn((d: any) => (d.targetUrl ? [] : ['ссылка'])),
  } as any;
}

const connected = { statusFor: jest.fn(async () => ({ connected: true, cabinetName: 'Кабинет', checkedAt: null, lastReason: null })) };
const notConnected = { statusFor: jest.fn(async () => ({ connected: false, cabinetName: null, checkedAt: null, lastReason: null })) };

const make = (drafts: any, accounts: any) =>
  new ChatToolsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, drafts, accounts);

describe('инструменты ассистентов: заслон запуска', () => {
  it('в CHAT_TOOLS нет ни одного инструмента, который запускает рекламу', () => {
    for (const t of CHAT_TOOLS as any[]) {
      expect(t.name).not.toMatch(/launch|start_ad|run_ad|запуст/i);
      const actions = t.input_schema?.properties?.action?.enum ?? [];
      for (const a of actions) expect(String(a)).not.toMatch(/launch|start|запуст/i);
    }
  });

  it('описание инструмента черновика прямо говорит, что запуск — не его дело', () => {
    const t = (CHAT_TOOLS as any[]).find((x) => x.name === 'manage_ad_draft');
    expect(t).toBeTruthy();
    expect(t.description).toMatch(/cannot launch|не запускает|only the user|нажат/i);
  });

  it('manage_ad_draft не принимает userId из аргументов', () => {
    const t = (CHAT_TOOLS as any[]).find((x) => x.name === 'manage_ad_draft');
    expect(Object.keys(t.input_schema.properties)).not.toContain('userId');
  });
});

describe('manage_ad_draft', () => {
  it('set режет заголовок длиннее 40 и текст длиннее 90 знаков', async () => {
    const drafts = fakeDrafts();
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', {
      action: 'set',
      headline: 'я'.repeat(60),
      body: 'б'.repeat(120),
    });

    expect(r.ok).toBe(true);
    const patch = drafts.upsert.mock.calls[0][1];
    expect(patch.headline).toHaveLength(40);
    expect(patch.body).toHaveLength(90);
  });

  it('set кладёт сумму, сроки и гео как числа, а не как строки', async () => {
    const drafts = fakeDrafts();
    await make(drafts, connected).executeTool('u1', 'manage_ad_draft', {
      action: 'set',
      amountRub: '3000',
      geo: [188],
      ageFrom: '25',
      targetUrl: 'https://example.ru/',
    });

    const patch = drafts.upsert.mock.calls[0][1];
    expect(patch.amountRub).toBe(3000);
    expect(patch.ageFrom).toBe(25);
    expect(patch.geoRegions).toEqual([188]);
  });

  it('пользователь берётся из подписи: userId в аргументах не читается', async () => {
    const drafts = fakeDrafts();
    await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'set', userId: 'u2', title: 'х' } as any);

    expect(drafts.upsert.mock.calls[0][0]).toBe('u1');
    expect(drafts.upsert.mock.calls[0][1]).not.toHaveProperty('userId');
  });

  it('submit без подключённого кабинета объясняет, что сначала надо подключить', async () => {
    const drafts = fakeDrafts({ targetUrl: 'https://example.ru/' });
    const r: any = await make(drafts, notConnected).executeTool('u1', 'manage_ad_draft', { action: 'submit' });

    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/кабинет/i);
    expect(drafts.submit).not.toHaveBeenCalled();
  });

  it('submit с неполным черновиком перечисляет, чего не хватает', async () => {
    const drafts = fakeDrafts();
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'submit' });

    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(['ссылка']);
    expect(drafts.submit).not.toHaveBeenCalled();
  });

  it('submit полного черновика переводит его на подтверждение и говорит, что дальше нажимает человек', async () => {
    const drafts = fakeDrafts({ targetUrl: 'https://example.ru/', amountRub: 3000 });
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'submit' });

    expect(r.ok).toBe(true);
    expect(drafts.submit).toHaveBeenCalledWith('u1', 'd1');
    expect(JSON.stringify(r)).toMatch(/Реклам|подтвержд/i);
  });

  it('show отдаёт сумму и срок, но ни одного рекламного термина', async () => {
    const drafts = fakeDrafts({ amountRub: 3000, dateStart: '2026-12-20', dateEnd: '2026-12-27', targetUrl: 'https://example.ru/' });
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'show' });

    expect(r.ok).toBe(true);
    expect(r.draft.amountRub).toBe(3000);
    expect(r.draft.dateStart).toBe('2026-12-20');
    expect(JSON.stringify(r)).not.toMatch(/CTR|CPC|CPM|bid|ставк/i);
  });

  it('show не отдаёт ни ключей кабинета, ни чужих полей черновика', async () => {
    const drafts = fakeDrafts({ targetUrl: 'https://example.ru/' });
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'show' });

    const dump = JSON.stringify(r);
    expect(dump).not.toMatch(/clientSecret|client_secret|userId|user_id/);
  });

  it('add_creative принимает наш адрес', async () => {
    const drafts = fakeDrafts();
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', {
      action: 'add_creative',
      imageUrl: 'https://my.linkeon.io/smm-media/linkeon-assets/images/out.png',
    });

    expect(r.ok).toBe(true);
    expect(drafts.upsert.mock.calls[0][1].creatives).toEqual([
      { url: 'https://my.linkeon.io/smm-media/linkeon-assets/images/out.png' },
    ]);
  });

  it('add_creative отвергает чужой адрес', async () => {
    const drafts = fakeDrafts();
    for (const url of ['https://evil.example/x.png', 'http://my.linkeon.io/static/a.jpg', 'https://my.linkeon.io.evil/x.png', 'file:///etc/passwd']) {
      const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'add_creative', imageUrl: url });
      expect(r.ok).toBe(false);
    }
    expect(drafts.upsert).not.toHaveBeenCalled();
  });

  it('add_creative добавляет к уже собранным макетам, а не затирает их', async () => {
    const drafts = fakeDrafts({ creatives: [{ url: 'https://my.linkeon.io/static/first.jpg' }] });
    await make(drafts, connected).executeTool('u1', 'manage_ad_draft', {
      action: 'add_creative',
      imageUrl: 'https://my.linkeon.io/static/second.jpg',
    });

    expect(drafts.upsert.mock.calls[0][1].creatives).toHaveLength(2);
  });

  it('незнакомое действие — отказ, а не молчаливая правка', async () => {
    const drafts = fakeDrafts();
    const r: any = await make(drafts, connected).executeTool('u1', 'manage_ad_draft', { action: 'launch' });

    expect(r.ok).toBe(false);
    expect(drafts.upsert).not.toHaveBeenCalled();
  });
});
