import { Pool } from 'pg';
import { LinkeonEventsService } from './linkeon-events.service';

/** Встречи тех, у кого календарь не подключён, — против живого Postgres (PROVISIONING_PG_URL). */
const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `linkeon_events_${process.pid}`;
const uid = (n: number) => `00000000-0000-4000-a000-00000000000${n}`;

maybe('LinkeonEventsService против живого Postgres', () => {
  jest.setTimeout(30_000);
  let admin: Pool;
  let pool: Pool;
  let svc: LinkeonEventsService;
  const list = (user: string, from: string, to: string) => svc.list(user, new Date(from), new Date(to));

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 4, options: `-c search_path=${SCHEMA}` });
    svc = new LinkeonEventsService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any);
    await svc.ensureTable();
    await svc.ensureTable(); // повторный старт бэка
  });
  afterEach(() => pool.query('DELETE FROM linkeon_events'));
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('разовая встреча: момент и конец — по поясу человека, чужие не видны', async () => {
    await svc.create('u', { title: 'Созвон', datetime: '2027-01-14T15:00:00', durationMin: 30, note: 'повестка' }, 'Europe/Moscow', uid(1));
    await expect(list('u', '2027-01-14T00:00:00Z', '2027-01-15T00:00:00Z')).resolves.toEqual([{
      at: '2027-01-14T12:00:00.000Z', end: '2027-01-14T12:30:00.000Z', title: 'Созвон', source: 'linkeon', uid: uid(1), description: 'повестка',
    }]);
    await expect(list('другой', '2027-01-14T00:00:00Z', '2027-01-15T00:00:00Z')).resolves.toEqual([]);
  });

  it('окно полуоткрытое: идущая сейчас видна, закончившаяся и начинающаяся на границе — нет', async () => {
    await svc.create('u', { title: 'X', datetime: '2027-01-14T15:00:00' }, 'Europe/Moscow', uid(1)); // 12:00–13:00Z
    expect(await list('u', '2027-01-14T12:30:00Z', '2027-01-14T18:00:00Z')).toHaveLength(1);
    expect(await list('u', '2027-01-14T13:00:00Z', '2027-01-14T18:00:00Z')).toHaveLength(0);
    expect(await list('u', '2027-01-14T06:00:00Z', '2027-01-14T12:00:00Z')).toHaveLength(0);
  });

  it('серия видна и на третий год; местный час держится через перевод часов; набор дат — каждая', async () => {
    await svc.create('u', { title: 'Планёрка', datetime: '2027-01-04T10:00:00', recurrence: { freq: 'weekly', byDay: ['MO'] } }, 'Europe/Berlin', uid(1));
    const at = async (from: string, to: string) => (await list('u', from, to)).map((e) => e.at);
    expect(await at('2029-07-01T00:00:00Z', '2029-07-10T00:00:00Z')).toEqual(['2029-07-02T08:00:00.000Z', '2029-07-09T08:00:00.000Z']);
    expect(await at('2029-12-02T00:00:00Z', '2029-12-04T00:00:00Z')).toEqual(['2029-12-03T09:00:00.000Z']);
    await svc.create('u', { title: 'Приём', dates: ['2027-02-03T09:00:00', '2027-02-05T11:00:00'] } as any, 'Europe/Moscow', uid(2));
    expect(await at('2027-02-02T00:00:00Z', '2027-02-06T00:00:00Z')).toEqual(['2027-02-03T06:00:00.000Z', '2027-02-05T08:00:00.000Z']);
  });

  it('тот же uid — та же запись с последними правками; чужую не перезаписать', async () => {
    await svc.create('u', { title: 'X', datetime: '2027-01-14T15:00:00' }, 'Europe/Moscow', uid(1));
    await svc.create('u', { title: 'X', datetime: '2027-01-14T16:00:00' }, 'Europe/Moscow', uid(1));
    await expect(svc.create('другой', { title: 'Y', datetime: '2027-01-14T17:00:00' }, 'Europe/Moscow', uid(1))).rejects.toThrow();
    expect((await list('u', '2027-01-14T00:00:00Z', '2027-01-15T00:00:00Z')).map((e) => [e.title, e.at])).toEqual([['X', '2027-01-14T13:00:00.000Z']]);
  });

  it('запись с негодным временем не прячет остальные', async () => {
    await svc.create('u', { title: 'Битая', datetime: '2027-01-14T9:00:00' }, 'Europe/Moscow', uid(1));
    await svc.create('u', { title: 'Целая', datetime: '2027-01-14T15:00:00' }, 'Europe/Moscow', uid(2));
    expect((await list('u', '2027-01-14T00:00:00Z', '2027-01-15T00:00:00Z')).map((e) => e.title)).toEqual(['Целая']);
  });

  it('удаляет только своё', async () => {
    await svc.create('u', { title: 'X', datetime: '2027-01-14T15:00:00' }, 'Europe/Moscow', uid(1));
    expect(await svc.remove('другой', uid(1))).toBe(false);
    expect(await svc.remove('u', 'не-uuid')).toBe(false);
    expect(await svc.remove('u', uid(1))).toBe(true);
    expect(await list('u', '2027-01-14T00:00:00Z', '2027-01-15T00:00:00Z')).toEqual([]);
  });
});
