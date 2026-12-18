import { Pool } from 'pg';
import { VkAdDraftService, VkAdDraftConflictError } from './vk-ad-draft.service';

const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `vk_ad_draft_spec_${process.pid}`;

const FULL = {
  title: 'Весенняя акция',
  targetUrl: 'https://example.ru/',
  amountRub: 3000,
  dateStart: '2026-12-20',
  dateEnd: '2026-12-27',
  geoRegions: [188],
  ageFrom: 25,
  ageTo: 45,
  sex: 'any',
  headline: 'Косметолог рядом',
  body: 'Запишитесь на первую консультацию',
  cta: 'learnMore',
  creatives: [{ url: 'https://my.linkeon.io/static/a.jpg' }],
};

maybe('VkAdDraftService (pg)', () => {
  let admin: Pool;
  let pool: Pool;
  let svc: VkAdDraftService;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 4, options: `-c search_path=${SCHEMA}` });
    svc = new VkAdDraftService({ query: (sql: string, p?: any[]) => pool.query(sql, p) } as any);
    await svc.migrate();
    await svc.migrate(); // повторный старт не падает
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE vk_ad_drafts');
  });

  it('первый upsert создаёт, второй правит тот же черновик', async () => {
    const a = await svc.upsert('u1', { title: 'Первый' });
    const b = await svc.upsert('u1', { amountRub: 1000 });

    expect(b.id).toBe(a.id);
    expect(b.title).toBe('Первый'); // не затёрлось незаданным полем
    expect(b.amountRub).toBe(1000);
    expect(b.version).toBe(2);
  });

  it('массив регионов и макеты читаются обратно теми же значениями', async () => {
    const d = await svc.upsert('u1', FULL);

    expect(d.geoRegions).toEqual([188]);
    expect(d.creatives).toEqual([{ url: 'https://my.linkeon.io/static/a.jpg' }]);
    expect(d.dateStart).toBe('2026-12-20');
  });

  it('правка после подтверждения стирает подтверждение', async () => {
    const d = await svc.upsert('u1', FULL);
    await svc.submit('u1', d.id);
    await svc.confirm('u1', d.id, d.version, 3000);

    // Вернулись к правке: кампания ещё не ушла — состояние снова draft.
    const after = await svc.upsert('u1', { headline: 'Другой заголовок' });
    expect(after.confirmedAt).toBeNull();
    expect(after.confirmedVersion).toBeNull();
    expect(after.state).toBe('draft');
  });

  it('повторный confirm той же версией не проходит: состояние уже не awaiting', async () => {
    const d = await svc.upsert('u1', FULL);
    const sub = await svc.submit('u1', d.id);
    await svc.confirm('u1', d.id, sub.version, 3000);

    await expect(svc.confirm('u1', d.id, sub.version, 3000)).rejects.toBeInstanceOf(VkAdDraftConflictError);
  });

  it('два одновременных confirm проходят ровно один раз', async () => {
    const d = await svc.upsert('u1', FULL);
    const sub = await svc.submit('u1', d.id);

    const results = await Promise.allSettled([
      svc.confirm('u1', d.id, sub.version, 3000),
      svc.confirm('u1', d.id, sub.version, 3000),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('confirm с чужой суммой не проходит', async () => {
    const d = await svc.upsert('u1', FULL);
    const sub = await svc.submit('u1', d.id);

    await expect(svc.confirm('u1', d.id, sub.version, 999)).rejects.toBeInstanceOf(VkAdDraftConflictError);
  });

  it('чужой черновик не виден и не подтверждается', async () => {
    const d = await svc.upsert('u1', FULL);
    const sub = await svc.submit('u1', d.id);

    await expect(svc.get('u2', d.id)).resolves.toBeNull();
    // Версия и сумма верные — единственная причина отказа в том, что это чужой черновик.
    await expect(svc.confirm('u2', d.id, sub.version, 3000)).rejects.toBeInstanceOf(VkAdDraftConflictError);
  });

  it('setVkIds и setState пишут, не трогая version', async () => {
    const d = await svc.upsert('u1', FULL);
    await svc.setVkIds(d.id, { planId: 48437212, groupId: 176253383 });
    await svc.setState(d.id, 'failed', 'no_money');

    const after = await svc.get('u1', d.id);
    expect(after!.vkPlanId).toBe(48437212);
    expect(after!.vkGroupId).toBe(176253383);
    expect(after!.vkBannerId).toBeNull();
    expect(after!.state).toBe('failed');
    expect(after!.lastReason).toBe('no_money');
    expect(after!.version).toBe(d.version);
  });

  it('запущенная кампания больше не правится: upsert заводит новый черновик', async () => {
    const d = await svc.upsert('u1', FULL);
    const sub = await svc.submit('u1', d.id);
    await svc.confirm('u1', d.id, sub.version, 3000);
    await svc.setState(d.id, 'running');

    const next = await svc.upsert('u1', { title: 'Вторая кампания' });

    expect(next.id).not.toBe(d.id);
    expect((await svc.get('u1', d.id))!.state).toBe('running');
    expect(await svc.runningFor('u1')).toHaveLength(1);
  });

  it('purgeForUser стирает свои черновики и не трогает чужие', async () => {
    await svc.upsert('u1', FULL);
    await svc.upsert('u2', FULL);

    await svc.purgeForUser('u1');

    expect(await svc.list('u1')).toHaveLength(0);
    expect(await svc.list('u2')).toHaveLength(1);
  });
});
