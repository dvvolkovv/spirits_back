import { Pool } from 'pg';
import { LinkeonTasksService } from './linkeon-tasks.service';

/** Дело с заданным uid: повтор после сбоя обязан попасть в ту же запись. База — PROVISIONING_PG_URL. */
const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `linkeon_tasks_${process.pid}`;
const UID = '00000000-0000-4000-a000-000000000001';

maybe('LinkeonTasksService против живого Postgres', () => {
  jest.setTimeout(30_000);
  let admin: Pool;
  let pool: Pool;
  let svc: LinkeonTasksService;

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 4, options: `-c search_path=${SCHEMA}` });
    svc = new LinkeonTasksService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any);
    await svc.ensureTable();
  });
  afterEach(() => pool.query('DELETE FROM linkeon_tasks'));
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('тот же uid — одно дело с последним сроком; без uid — каждый раз новое', async () => {
    await svc.create('u', { title: 'X', due: '2027-01-14T09:00:00+03:00' }, UID);
    await expect(svc.create('u', { title: 'X', due: '2027-01-14T10:00:00+03:00' }, UID)).resolves.toEqual({ uid: UID });
    const r = await pool.query('SELECT uid, due FROM linkeon_tasks');
    expect(r.rows).toEqual([{ uid: UID, due: new Date('2027-01-14T07:00:00Z') }]);
    await svc.create('u', { title: 'X' });
    await svc.create('u', { title: 'X' });
    expect((await pool.query('SELECT 1 FROM linkeon_tasks')).rowCount).toBe(3);
  });

  it('чужое дело с тем же uid не перезаписывается', async () => {
    await svc.create('u', { title: 'моё' }, UID);
    await expect(svc.create('другой', { title: 'чужое' }, UID)).rejects.toThrow();
    expect((await pool.query('SELECT user_id, title FROM linkeon_tasks')).rows).toEqual([{ user_id: 'u', title: 'моё' }]);
  });

  describe('getState — что с делом сейчас', () => {
    const DUE = '2027-01-14T09:00:00+03:00';
    const day = '2027-01-15';

    it('разовое: открыто со сроком и названием; сделано, снято, удалено, чужое — gone', async () => {
      await svc.create('u', { title: 'X', due: DUE }, UID);
      expect(await svc.getState('u', UID)).toEqual({ state: 'open', title: 'X', due: new Date(DUE) });
      expect(await svc.getState('чужой', UID)).toEqual({ state: 'gone' });
      await svc.setDone('u', UID, true);
      expect(await svc.getState('u', UID)).toEqual({ state: 'gone' });
      await svc.setDone('u', UID, false);
      await svc.drop('u', UID);
      expect(await svc.getState('u', UID)).toEqual({ state: 'gone' });
      expect(await svc.getState('u', '00000000-0000-4000-a000-000000000009')).toEqual({ state: 'gone' });
    });

    it('рутина: закрыт один день — closed только для него; перенос дня виден как срок', async () => {
      await svc.create('u', { title: 'Y', due: DUE, recurrence: { freq: 'daily' } }, UID);
      expect(await svc.getState('u', UID, day)).toEqual({ state: 'open', title: 'Y' });
      await svc.setDone('u', UID, true, day);
      expect(await svc.getState('u', UID, day)).toEqual({ state: 'closed' });
      expect(await svc.getState('u', UID, '2027-01-16')).toEqual({ state: 'open', title: 'Y' });
      await svc.reschedule('u', UID, '2027-01-16T12:00:00Z', '2027-01-16');
      expect(await svc.getState('u', UID, '2027-01-16')).toEqual({ state: 'open', title: 'Y', due: new Date('2027-01-16T12:00:00Z') });
      await svc.drop('u', UID);
      expect(await svc.getState('u', UID, '2027-01-16')).toEqual({ state: 'gone' });
    });
  });
});
