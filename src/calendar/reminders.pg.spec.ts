import { Pool } from 'pg';
import { Reminder, RemindersService } from './reminders.service';
import { StoredRecord } from './calendar.types';

/**
 * Напоминания против живого Postgres: «отправил один» и «удалённому не шлём» решает база.
 * База — PROVISIONING_PG_URL, своя схема на процесс.
 */
const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `reminders_${process.pid}`;
const P = '11111111-1111-4111-a111-111111111111';
const REF = '22222222-2222-4222-a222-222222222222';
const at = (s: string) => new Date(s);

maybe('RemindersService против живого Postgres', () => {
  jest.setTimeout(30_000);
  let admin: Pool;
  let pool: Pool;
  let svc: RemindersService;
  const NOW = at('2027-01-14T06:00:00Z'); // 09:00 в Москве

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 6, options: `-c search_path=${SCHEMA}` });
    await pool.query(`CREATE TABLE user_id (internal_id text PRIMARY KEY, state text NOT NULL)`);
    svc = new RemindersService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any);
    await svc.ensureTable();
    await svc.ensureTable();
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM reminders');
    await pool.query('DELETE FROM user_id');
    await pool.query(`INSERT INTO user_id VALUES ('u','active'),('ушёл','deleted')`);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  const task = (event: any, source: StoredRecord['source'] = 'linkeon_task'): StoredRecord => ({ source, uid: REF, event: { title: 'Позвонить', ...event } });
  const plan = (rec: StoredRecord, o: { user?: string; tz?: string; now?: Date; proposal?: string } = {}) =>
    svc.scheduleStored(o.user ?? 'u', o.proposal ?? P, [rec], o.tz ?? 'Europe/Moscow', o.now ?? NOW);
  const rows = async () => (await pool.query('SELECT * FROM reminders ORDER BY due_at')).rows;
  const claimAt = (s: string) => svc.claimDue(at(s));

  describe('когда напоминаем', () => {
    it('дело — в свой срок, встреча — за 30 минут; пояс человека', async () => {
      expect(await plan(task({ datetime: '2027-01-14T15:00:00' }))).toBe(1);
      expect((await rows())[0]).toMatchObject({ title: 'Позвонить', ref_uid: REF, due_at: at('2027-01-14T12:00:00Z'), status: 'pending', tz: 'Europe/Moscow' });
      await plan(task({ datetime: '2027-01-14T15:00:00' }, 'linkeon_event'), { proposal: REF });
      expect((await rows())[0].due_at).toEqual(at('2027-01-14T11:30:00Z'));
    });

    it('до встречи меньше получаса — в её начало; прошедшее и без времени — никогда', async () => {
      await plan(task({ datetime: '2027-01-14T09:10:00' }, 'linkeon_event'));
      expect((await rows())[0].due_at).toEqual(at('2027-01-14T06:10:00Z'));
      await pool.query('DELETE FROM reminders');
      expect(await plan(task({ datetime: '2027-01-14T08:59:00' }))).toBe(0);
      expect(await plan(task({}))).toBe(0);
      expect(await plan(task({ recurrence: { freq: 'daily' } }))).toBe(0);
      expect(await rows()).toHaveLength(0);
    });

    it('повтор — с ближайшего срока; набор дат — на каждую из будущих', async () => {
      await plan(task({ datetime: '2027-01-10T08:00:00', recurrence: { freq: 'daily' } }));
      expect((await rows())[0]).toMatchObject({ occurrence: '2027-01-15T08:00:00', due_at: at('2027-01-15T05:00:00Z') });
      await pool.query('DELETE FROM reminders');
      expect(await plan(task({ dates: ['2027-01-13T10:00:00', '2027-01-16T10:00:00', '2027-01-20T10:00:00'] }, 'linkeon_event'))).toBe(2);
      expect((await rows()).map((r) => r.occurrence)).toEqual(['2027-01-16T10:00:00', '2027-01-20T10:00:00']);
    });

    it('то же предложение ещё раз — та же строка с новым временем', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00' }));
      await plan(task({ datetime: '2027-01-14T16:00:00' }));
      expect((await rows()).map((r) => r.due_at)).toEqual([at('2027-01-14T13:00:00Z')]);
    });
  });

  describe('захват', () => {
    it('два процесса разом делят строки без пересечений; раньше срока не берут', async () => {
      for (let i = 0; i < 30; i++) await plan(task({ datetime: '2027-01-14T15:00:00' }), { proposal: `p${i}` });
      expect(await claimAt('2027-01-14T11:59:59Z')).toEqual([]);
      const [a, b] = await Promise.all([claimAt('2027-01-14T12:00:00Z'), claimAt('2027-01-14T12:00:00Z')]);
      const ids = [...a, ...b, ...(await claimAt('2027-01-14T12:00:00Z'))].map((r) => r.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(30);
      expect(a[0]).toMatchObject({ userId: 'u', attempts: 1, dueAt: at('2027-01-14T12:00:00Z') });
    });

    it('удалённый аккаунт не берётся', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00' }), { user: 'ушёл' });
      expect(await claimAt('2027-01-15T00:00:00Z')).toEqual([]);
    });
  });

  const claimOne = async (s: string): Promise<Reminder> => (await claimAt(s))[0];

  describe('после отправки', () => {
    it('разовое закрывается, сообщение запоминается', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00' }));
      const r = await claimOne('2027-01-14T12:00:00Z');
      await svc.advance(r, { now: at('2027-01-14T12:00:01Z'), sent: true, chatId: 5, messageId: 7 });
      expect((await rows())[0]).toMatchObject({ status: 'done', sent_at: at('2027-01-14T12:00:01Z'), tg_chat_id: '5', tg_message_id: '7' });
    });

    it('повтор: тот же местный час через перевод часов', async () => {
      await plan(task({ datetime: '2027-03-27T09:00:00', recurrence: { freq: 'daily' } }), { tz: 'Europe/Berlin', now: at('2027-03-27T00:00:00Z') });
      const r = await claimOne('2027-03-27T08:00:00Z');
      await svc.advance(r, { now: at('2027-03-27T08:00:05Z'), sent: true });
      expect((await rows())[0]).toMatchObject({ status: 'pending', attempts: 0, occurrence: '2027-03-28T09:00:00', due_at: at('2027-03-28T07:00:00Z') });
    });

    it('после простоя — один раз, а не пачкой; последнее вхождение закрывает строку', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00', recurrence: { freq: 'daily', until: '2027-01-20' } }));
      await svc.advance(await claimOne('2027-01-18T10:00:00Z'), { now: at('2027-01-18T10:00:00Z') });
      expect((await rows())[0].occurrence).toBe('2027-01-18T15:00:00');
      await svc.advance(await claimOne('2027-01-20T12:00:00Z'), { now: at('2027-01-20T12:00:00Z'), sent: true });
      expect((await rows())[0].status).toBe('done');
    });

    it('встреча каждый день: следующее — завтра, а не та же через 30 минут', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00', recurrence: { freq: 'daily' } }, 'linkeon_event'));
      await svc.advance(await claimOne('2027-01-14T11:30:00Z'), { now: at('2027-01-14T11:30:01Z'), sent: true });
      expect((await rows())[0].due_at).toEqual(at('2027-01-15T11:30:00Z'));
    });
  });

  describe('сбои', () => {
    it('повторная попытка: назначенный момент прежний, попытка растёт', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00' }));
      await svc.retry(await claimOne('2027-01-14T12:00:00Z'), at('2027-01-14T12:01:00Z'));
      expect(await claimAt('2027-01-14T12:00:59Z')).toEqual([]);
      expect(await claimOne('2027-01-14T12:01:00Z')).toMatchObject({ attempts: 2, dueAt: at('2027-01-14T12:00:00Z') });
    });

    it('процесс упал посреди отправки — через 10 минут закрываем, второй раз не шлём', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00', recurrence: { freq: 'daily' } }));
      await claimOne('2027-01-14T12:00:00Z');
      expect(await svc.releaseStuck(at('2027-01-14T12:09:00Z'))).toBe(0);
      expect(await svc.releaseStuck(at('2027-01-14T12:11:00Z'))).toBe(1);
      expect((await rows())[0]).toMatchObject({ status: 'pending', occurrence: '2027-01-15T15:00:00', sent_at: null });
    });

    it('отменили во время отправки — итог отправки строку не оживляет', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00', recurrence: { freq: 'daily' } }));
      const r = await claimOne('2027-01-14T12:00:00Z');
      await svc.cancelByRef('чужой', REF);
      expect((await rows())[0].status).toBe('sending');
      await svc.cancelByRef('u', REF);
      await svc.advance(r, { now: at('2027-01-14T12:00:01Z'), sent: true });
      await svc.retry(r, at('2027-01-14T12:01:00Z'));
      expect((await rows())[0].status).toBe('cancelled');
    });
  });

  describe('«Через час» и перенос', () => {
    it('два нажатия — одно напоминание через час; срок дела и само напоминание не меняются', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00', recurrence: { freq: 'daily' } }));
      const r = await claimOne('2027-01-14T12:00:00Z');
      await svc.advance(r, { now: at('2027-01-14T12:00:01Z'), sent: true });
      const now = at('2027-01-14T12:05:00Z');
      const [a, b] = await Promise.all([svc.snooze(r, '2027-01-14', 60, now), svc.snooze(r, '2027-01-14', 60, now)]);
      expect(a).toEqual(at('2027-01-14T13:05:00Z'));
      expect(b).toEqual(a);
      expect((await rows()).map((x) => [x.snoozed, x.due_at, x.occurrence.slice(0, 10)])).toEqual([
        [true, at('2027-01-14T13:05:00Z'), '2027-01-14'], [false, at('2027-01-15T12:00:00Z'), '2027-01-15'],
      ]);
      const again = await claimOne('2027-01-14T13:05:00Z');
      expect(again).toMatchObject({ snoozed: true, refUid: REF, recurrence: null });
      await svc.advance(again, { now: at('2027-01-14T13:05:01Z'), sent: true });
      // Отложенное можно отложить ещё раз.
      expect(await svc.snooze(again, '2027-01-14', 60, at('2027-01-14T13:06:00Z'))).toEqual(at('2027-01-14T14:06:00Z'));
    });

    it('дело перенесли — напомним в новый срок, даже если уже напоминали; в прошлое — не напомним', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00' }));
      await svc.moved('u', REF, at('2027-01-14T10:00:00Z'), undefined, NOW);
      expect((await rows())[0]).toMatchObject({ due_at: at('2027-01-14T10:00:00Z'), next_at: at('2027-01-14T10:00:00Z'), occurrence: '2027-01-14T13:00:00' });
      await svc.advance(await claimOne('2027-01-14T10:00:00Z'), { now: at('2027-01-14T10:00:01Z'), sent: true });
      await svc.moved('u', REF, at('2027-01-15T06:00:00Z'), undefined, at('2027-01-14T10:30:00Z'));
      expect((await rows())[0]).toMatchObject({ status: 'pending', due_at: at('2027-01-15T06:00:00Z') });
      await svc.moved('u', REF, at('2027-01-13T06:00:00Z'), undefined, at('2027-01-14T10:30:00Z'));
      expect((await rows())[0].status).toBe('done');
    });

    it('перенесли одно вхождение рутины — сдвигается оно, день остаётся прежним; чужой день не трогаем', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00', recurrence: { freq: 'daily' } }));
      await svc.moved('u', REF, at('2027-01-16T10:00:00Z'), '2027-01-16', NOW);
      expect((await rows())[0].due_at).toEqual(at('2027-01-14T12:00:00Z'));
      await svc.moved('u', REF, at('2027-01-14T18:00:00Z'), '2027-01-14', NOW);
      expect((await rows())[0]).toMatchObject({ due_at: at('2027-01-14T18:00:00Z'), occurrence: '2027-01-14T15:00:00', anchor: '2027-01-14T15:00:00' });
      await svc.advance(await claimOne('2027-01-14T18:00:00Z'), { now: at('2027-01-14T18:00:01Z'), sent: true });
      expect((await rows())[0].due_at).toEqual(at('2027-01-15T12:00:00Z'));
    });

    it('get: по id, не-uuid — null', async () => {
      await plan(task({ datetime: '2027-01-14T15:00:00' }));
      const id = (await rows())[0].id;
      expect(await svc.get(id)).toMatchObject({ id, userId: 'u', title: 'Позвонить', leadMin: 0 });
      expect(await svc.get('x')).toBeNull();
    });
  });

  describe('больше не напоминать', () => {
    it('список — только то, что ещё придёт, ближайшие сверху, своё', async () => {
      const [soon, later, sent, foreign] = ['1', '2', '3', '4'].map((n) => P.replace(/^1/, n));
      await pool.query(`INSERT INTO user_id VALUES ('чужой','active')`);
      await plan(task({ title: 'Позже', datetime: '2027-01-16T09:00:00' }), { proposal: later });
      await plan(task({ title: 'Скоро', datetime: '2027-01-15T09:00:00' }), { proposal: soon });
      await plan(task({ title: 'Чужое', datetime: '2027-01-15T09:00:00' }), { proposal: foreign, user: 'чужой' });
      await plan(task({ title: 'Пришло', datetime: '2027-01-14T09:30:00' }), { proposal: sent });
      const [r] = await claimAt('2027-01-14T06:30:00Z');
      await svc.advance(r, { now: at('2027-01-14T06:30:00Z'), sent: true });
      expect((await svc.listPending('u')).map((x) => x.title)).toEqual(['Скоро', 'Позже']);
    });

    it('снимается вся серия; чужое, пришедшее и мусор — нет', async () => {
      await plan(task({ datetime: '2027-01-15T09:00:00', recurrence: { freq: 'daily' } }));
      const id = (await rows())[0].id;
      expect(await svc.cancel('чужой', id)).toBeNull();
      expect(await svc.cancel('u', 'мусор')).toBeNull();
      expect(await svc.cancel('u', id)).toMatchObject({ id, title: 'Позвонить', source: 'linkeon_task' });
      expect(await claimAt('2027-01-20T06:00:00Z')).toEqual([]);
      expect(await svc.cancel('u', id)).toBeNull();
    });
  });

  it('hasChannel: пуш или включённый Telegram; узнать не удалось — считаем, что есть', async () => {
    expect(await svc.hasChannel('u')).toBe(true); // таблиц нет
    await pool.query(`CREATE TABLE push_subscriptions (user_id text)`);
    await pool.query(`CREATE TABLE tg_user_identities (linkeon_user_id text)`);
    await pool.query(`CREATE TABLE tg_bot_settings (key text PRIMARY KEY, value jsonb)`);
    expect(await svc.hasChannel('u')).toBe(false);
    await pool.query(`INSERT INTO tg_user_identities VALUES ('u')`);
    expect(await svc.hasChannel('u')).toBe(false); // привязан, но напоминания в Telegram выключены
    await pool.query(`INSERT INTO tg_bot_settings VALUES ('tg_calendar_mode', '"on"')`);
    expect(await svc.hasChannel('u')).toBe(true);
    expect(await svc.hasChannel('v')).toBe(false);
    await pool.query(`INSERT INTO push_subscriptions VALUES ('v')`);
    expect(await svc.hasChannel('v')).toBe(true);
  });
});
