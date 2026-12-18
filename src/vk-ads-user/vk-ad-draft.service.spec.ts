import { VkAdDraftService, type AdDraft } from './vk-ad-draft.service';

/** Поддельный pg: запоминает запросы и отдаёт заготовленные строки. */
function fakePg(rows: any[][] = []) {
  const calls: { sql: string; params: any[] }[] = [];
  let i = 0;
  return {
    calls,
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      const r = rows[i++] ?? [];
      return { rows: r, rowCount: r.length };
    }),
  } as any;
}

const row = (over: Partial<Record<string, any>> = {}) => ({
  id: 'd1',
  user_id: 'u1',
  state: 'draft',
  objective: 'site',
  title: 'Акция',
  target_url: 'https://example.ru/',
  amount_rub: 3000,
  date_start: '2026-12-20',
  date_end: '2026-12-27',
  geo_regions: [188],
  age_from: 25,
  age_to: 45,
  sex: 'any',
  headline: 'Заголовок',
  body: 'Текст объявления',
  cta: 'learnMore',
  creatives: [{ url: 'https://my.linkeon.io/static/a.jpg' }],
  version: 1,
  confirmed_version: null,
  confirmed_amount_rub: null,
  confirmed_at: null,
  vk_plan_id: null,
  vk_group_id: null,
  vk_banner_id: null,
  last_reason: null,
  updated_at: new Date('2026-12-18T10:00:00Z'),
  ...over,
});

describe('VkAdDraftService', () => {
  it('upsert создаёт черновик в состоянии draft с version 1', async () => {
    const pg = fakePg([[row()]]);
    const s = new VkAdDraftService(pg);

    const d = await s.upsert('u1', { title: 'Акция' });

    expect(d.state).toBe('draft');
    expect(d.version).toBe(1);
    expect(d.userId).toBe('u1');
  });

  it('любая правка поднимает version и стирает подтверждение', async () => {
    const pg = fakePg([[row({ version: 2 })]]);
    const s = new VkAdDraftService(pg);

    await s.upsert('u1', { amountRub: 5000 });

    const sql = pg.calls[0].sql.replace(/\s+/g, ' ');
    expect(sql).toMatch(/version\s*=\s*vk_ad_drafts\.version \+ 1/);
    expect(sql).toMatch(/confirmed_version\s*=\s*NULL/);
    expect(sql).toMatch(/confirmed_at\s*=\s*NULL/);
  });

  it('upsert не трогает чужой черновик: user_id в условии', async () => {
    const pg = fakePg([[row()]]);
    const s = new VkAdDraftService(pg);

    await s.upsert('u1', { title: 'х' });

    expect(pg.calls[0].sql).toContain('user_id');
    expect(pg.calls[0].params).toContain('u1');
  });

  it('get по чужому id отдаёт null, как по несуществующему', async () => {
    const pg = fakePg([[]]);
    const s = new VkAdDraftService(pg);

    await expect(s.get('u2', 'd1')).resolves.toBeNull();
    expect(pg.calls[0].params).toEqual(['u2', 'd1']);
  });

  it('submit отказывает, пока нет ссылки, суммы, заголовка, текста и макета', async () => {
    const cases: Partial<AdDraft>[] = [
      { targetUrl: null },
      { amountRub: null },
      { headline: null },
      { body: null },
      { creatives: [] },
      { dateStart: null },
    ];
    for (const over of cases) {
      const base = row();
      const pg = fakePg([[{ ...base, ...toColumns(over) }]]);
      const s = new VkAdDraftService(pg);
      await expect(s.submit('u1', 'd1')).rejects.toThrow(/не хватает|неполн/i);
      // Ни одного UPDATE: отказ случился до записи.
      expect(pg.calls.filter((c) => /UPDATE\s+vk_ad_drafts/i.test(c.sql))).toHaveLength(0);
    }
  });

  it('submit переводит draft → awaiting', async () => {
    const pg = fakePg([[row()], [row({ state: 'awaiting' })]]);
    const s = new VkAdDraftService(pg);

    const d = await s.submit('u1', 'd1');

    expect(d.state).toBe('awaiting');
    expect(pg.calls[1].sql).toMatch(/awaiting/);
  });

  it('confirm требует ровно ту version и ту сумму, что показали человеку', async () => {
    const pg = fakePg([[]]);
    const s = new VkAdDraftService(pg);

    await expect(s.confirm('u1', 'd1', 1, 3000)).rejects.toThrow(/изменил/i);

    const sql = pg.calls[0].sql.replace(/\s+/g, ' ');
    // Состояния два: подтверждение возможно и после осечки запуска (повтор).
    expect(sql).toMatch(/state IN \('awaiting', 'failed'\)/);
    expect(sql).toMatch(/version\s*=\s*\$/);
    expect(sql).toMatch(/amount_rub\s*=\s*\$/);
    expect(pg.calls[0].params).toEqual(expect.arrayContaining(['u1', 'd1', 1, 3000]));
  });

  it('confirm — один запрос: проверка и перевод состояния неразделимы', async () => {
    const pg = fakePg([[row({ state: 'launching', confirmed_version: 1, confirmed_amount_rub: 3000 })]]);
    const s = new VkAdDraftService(pg);

    const d = await s.confirm('u1', 'd1', 1, 3000);

    expect(d.state).toBe('launching');
    expect(pg.calls).toHaveLength(1);
  });

  it('confirm из состояния running не проходит: запрос ищет только awaiting', async () => {
    const pg = fakePg([[]]);
    const s = new VkAdDraftService(pg);

    await expect(s.confirm('u1', 'd1', 1, 3000)).rejects.toThrow();
    expect(pg.calls[0].sql).not.toMatch(/'running'/);
  });

  it('runningFor отдаёт только идущие кампании этого человека', async () => {
    const pg = fakePg([[row({ state: 'running' })]]);
    const s = new VkAdDraftService(pg);

    const list = await s.runningFor('u1');

    expect(list).toHaveLength(1);
    expect(pg.calls[0].params).toEqual(['u1']);
    expect(pg.calls[0].sql).toMatch(/running|launching|stopping/);
  });

  it('setVkIds пишет идентификаторы VK и не трогает version', async () => {
    const pg = fakePg([[]]);
    const s = new VkAdDraftService(pg);

    await s.setVkIds('d1', { planId: 48437212, groupId: 176253383, bannerId: 222438261 });

    expect(pg.calls[0].sql).not.toMatch(/version/);
    expect(pg.calls[0].params).toEqual(expect.arrayContaining([48437212, 176253383, 222438261]));
  });

  it('setState записывает причину и не поднимает version', async () => {
    const pg = fakePg([[]]);
    const s = new VkAdDraftService(pg);

    await s.setState('d1', 'failed', 'no_money');

    expect(pg.calls[0].params).toEqual(expect.arrayContaining(['failed', 'no_money']));
    expect(pg.calls[0].sql).not.toMatch(/version\s*=\s*vk_ad_drafts\.version/);
  });
});

/** Частичный AdDraft → колонки строки базы: тесты удобнее писать в терминах модели. */
function toColumns(over: Partial<AdDraft>): Record<string, any> {
  const map: Record<string, string> = {
    targetUrl: 'target_url',
    amountRub: 'amount_rub',
    dateStart: 'date_start',
    dateEnd: 'date_end',
    headline: 'headline',
    body: 'body',
    creatives: 'creatives',
  };
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(over)) out[map[k] ?? k] = v;
  return out;
}
