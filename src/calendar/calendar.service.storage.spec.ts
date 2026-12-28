import { CalendarService } from './calendar.service';
import { YandexCalDavConnector } from './caldav';

/** Куда ложится принятое предложение и что отвечает запись: по ответу заводится напоминание. */
describe('CalendarService: запись принятого предложения', () => {
  const EVENT = { title: 'Созвон', datetime: '2027-01-14T15:00:00' };
  const P = '11111111-1111-4111-a111-111111111111';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/;

  function make(o: { yandex?: boolean; taler?: boolean } = {}) {
    process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef';
    jest.spyOn(require('./crypto'), 'decryptSecret').mockReturnValue('pass');
    const pg = {
      query: jest.fn(async (sql: string) => {
        if (/SELECT state FROM user_id/.test(sql)) return { rows: [{ state: 'active' }] };
        if (/provider='yandex'/.test(sql)) return { rows: o.yandex ? [{ base_url: 'https://caldav.yandex.ru', username: 'u', secret_enc: 'x', collection_url: 'https://caldav.yandex.ru/c/' }] : [] };
        return { rows: [] };
      }),
    };
    const store = { getConnection: jest.fn(async () => (o.taler ? { status: 'connected' } : null)) };
    const taler = {
      createEvent: jest.fn(async (..._a: any[]) => ({ created: 1, failed: 0, ids: ['1'] })),
      createTask: jest.fn(async (..._a: any[]) => ({ ok: true, uid: 'tt' })),
      listEvents: jest.fn(async () => []),
    };
    const tasks = { create: jest.fn(async (_u: string, _t: any, uid?: string) => ({ uid: uid ?? 'случайный' })) };
    const events = {
      create: jest.fn(async (..._a: any[]) => {}), remove: jest.fn(async () => true),
      list: jest.fn(async () => [{ at: '2027-01-14T12:00:00.000Z', title: 'Созвон', source: 'linkeon', uid: 'e' }]),
    };
    const reminders = {
      scheduleStored: jest.fn(async (..._a: any[]) => 1), cancelByRef: jest.fn(async () => {}), moved: jest.fn(async (..._a: any[]) => {}),
      listPending: jest.fn(async (): Promise<any[]> => []), cancel: jest.fn(async (..._a: any[]): Promise<any> => null),
    };
    const svc = new CalendarService(pg as any, store as any, taler as any, tasks as any, undefined,
      { forUser: async () => ({ tz: 'Europe/Moscow', known: true }) } as any, events as any, reminders as any);
    const onWrite = jest.fn(); svc.onWrite = onWrite;
    return { svc, taler, tasks, events, reminders, onWrite };
  }
  afterEach(() => jest.restoreAllMocks());

  it('календаря нет — встречу хранит Linkeon; повтор того же предложения — та же запись', async () => {
    const { svc, events, onWrite } = make();
    const r = await svc.createEvent('u', EVENT, P);
    expect(r).toMatchObject({ ok: true, created: 1, failed: 0, stored: [{ source: 'linkeon_event', event: EVENT }] });
    await svc.createEvent('u', EVENT, P);
    expect(events.create.mock.calls[0]).toEqual(['u', EVENT, 'Europe/Moscow', expect.stringMatching(UUID)]);
    expect(events.create.mock.calls[1][3]).toBe(events.create.mock.calls[0][3]);
    expect(r.stored![0].uid).toBe(events.create.mock.calls[0][3]);
    expect(onWrite).toHaveBeenCalledWith('u');
  });

  it('набор дат без календаря — своя встреча на каждую: отменить можно одну, не стирая остальные', async () => {
    const { svc, events } = make();
    const dates = ['2027-01-14T09:00:00', '2027-01-21T11:00:00'];
    const r = await svc.createEvent('u', { title: 'Приём', note: 'к.3', dates } as any, P);
    expect(r).toMatchObject({ ok: true, created: 2, failed: 0 });
    expect(events.create.mock.calls.map((c) => c[1])).toEqual(dates.map((datetime) => ({ title: 'Приём', note: 'к.3', datetime })));
    expect(r.stored!.map((s) => [s.uid, s.event.datetime])).toEqual(events.create.mock.calls.map((c, i) => [c[3], dates[i]]));
    expect(new Set(r.uids).size).toBe(2);
    await svc.createEvent('u', { title: 'Приём', dates } as any, P);
    expect(events.create.mock.calls.slice(2).map((c) => c[3])).toEqual(r.uids);
  });

  it('мимо предложения (быстрый ввод лаунчера) — как раньше: календарь не подключён', async () => {
    const { svc, events } = make();
    await expect(svc.createEvent('u', EVENT)).resolves.toEqual({ ok: false, error: 'Календарь не подключён' });
    expect(events.create).not.toHaveBeenCalled();
  });

  it('календарь подключён — пишем в него, с uid из предложения; своих напоминаний не просим', async () => {
    const put = jest.spyOn(YandexCalDavConnector.prototype, 'createEvent').mockResolvedValue({ created: 1, failed: 0, uids: ['1'] });
    const y = make({ yandex: true });
    expect((await y.svc.createEvent('u', EVENT, P)).stored).toBeUndefined();
    expect(put.mock.calls[0][2]).toMatch(UUID);
    expect(y.events.create).not.toHaveBeenCalled();
    const t = make({ taler: true });
    expect((await t.svc.createEvent('u', EVENT, P)).stored).toBeUndefined();
    expect(t.taler.createEvent.mock.calls[0][3]).toMatch(UUID);
  });

  it('дело: что и куда записано; набор дат — своя запись на каждую, uid устойчивые', async () => {
    const { svc, tasks } = make();
    const one = await svc.createTaskFromProposal('u', EVENT, P);
    expect(one).toEqual([{ source: 'linkeon_task', uid: expect.stringMatching(UUID), event: EVENT }]);
    const dates = ['2027-01-14T09:00:00', '2027-01-15T09:00:00'];
    const many = await svc.createTaskFromProposal('u', { title: 'X', dates }, P);
    expect(many!.map((r) => r.event.datetime)).toEqual(dates);
    expect(new Set(many!.map((r) => r.uid)).size).toBe(2);
    await svc.createTaskFromProposal('u', { title: 'X', dates }, P);
    expect(tasks.create.mock.calls.slice(3).map((c) => c[2])).toEqual(many!.map((r) => r.uid));
    const t = make({ taler: true });
    await expect(t.svc.createTaskFromProposal('u', EVENT, P)).resolves.toEqual([{ source: 'talerid_task', uid: 'tt', event: EVENT }]);
  });

  it('«что у меня завтра» видит встречи Linkeon; удаляются они у нас', async () => {
    const { svc, events, reminders } = make();
    await expect(svc.listEvents('u', new Date(0), new Date(1))).resolves.toMatchObject([{ source: 'linkeon', title: 'Созвон' }]);
    await expect(svc.deleteEvent('u', 'e', 'linkeon')).resolves.toEqual({ ok: true });
    expect(events.remove).toHaveBeenCalledWith('u', 'e');
    expect(reminders.cancelByRef).toHaveBeenCalledWith('u', 'e');
    events.remove.mockResolvedValue(false);
    await expect(svc.deleteEvent('u', 'e', 'linkeon')).resolves.toMatchObject({ ok: false });
  });

  it('напоминание: завели — true, не о чем — undefined, сбой — false и в журнал', async () => {
    const { svc, reminders } = make();
    const stored = [{ source: 'linkeon_task' as const, uid: 't', event: EVENT }];
    await expect(svc.remindAbout('u', P, stored)).resolves.toBe(true);
    expect(reminders.scheduleStored).toHaveBeenCalledWith('u', P, stored, 'Europe/Moscow');
    reminders.scheduleStored.mockResolvedValue(0);
    await expect(svc.remindAbout('u', P, stored)).resolves.toBeUndefined();
    await expect(svc.remindAbout('u', P, undefined)).resolves.toBeUndefined();
    reminders.scheduleStored.mockRejectedValue(new Error('база'));
    await expect(svc.remindAbout('u', P, stored)).resolves.toBe(false);
  });

  it('список напоминаний для ассистента: местное время, дело или встреча, повтор', async () => {
    const { svc, reminders } = make();
    const row = { userId: 'u', tz: 'Europe/Moscow', recurrence: null, occurrence: '2027-01-14T15:00:00' };
    reminders.listPending.mockResolvedValue([
      { ...row, id: 'a', title: 'Созвон', source: 'linkeon_event', dueAt: new Date('2027-01-14T11:30:00Z') },
      { ...row, id: 'b', title: 'Таблетка', source: 'talerid_task', dueAt: new Date('2027-01-14T12:00:00Z'), recurrence: { freq: 'daily' } },
      { ...row, id: 'c', title: 'Таблетка', source: 'talerid_task', dueAt: new Date('2027-01-14T13:00:00Z'), recurrence: { freq: 'daily' }, snoozed: true },
    ]);
    await expect(svc.listReminders('u')).resolves.toEqual([
      { id: 'a', title: 'Созвон', kind: 'meeting', at: '2027-01-14T14:30:00', starts: '2027-01-14T15:00:00' },
      { id: 'b', title: 'Таблетка', kind: 'task', at: '2027-01-14T15:00:00', repeat: { freq: 'daily' } },
      { id: 'c', title: 'Таблетка', kind: 'task', at: '2027-01-14T16:00:00' }, // «через час» — один раз
    ]);
  });

  it('снять напоминание: встреча остаётся, пока не просят удалить и её; дело не удаляем никогда', async () => {
    const { svc, reminders, events } = make();
    reminders.cancel.mockResolvedValue({ title: 'Созвон', source: 'linkeon_event', refUid: 'e' });
    await expect(svc.cancelReminder('u', 'a')).resolves.toEqual({ title: 'Созвон', meetingDeleted: false });
    expect(events.remove).not.toHaveBeenCalled();
    await expect(svc.cancelReminder('u', 'a', true)).resolves.toEqual({ title: 'Созвон', meetingDeleted: true });
    expect(events.remove).toHaveBeenCalledWith('u', 'e');
    reminders.cancel.mockResolvedValue({ title: 'Таблетка', source: 'linkeon_task', refUid: 't' });
    await expect(svc.cancelReminder('u', 'b', true)).resolves.toEqual({ title: 'Таблетка', meetingDeleted: false });
    expect(events.remove).toHaveBeenCalledTimes(1);
    reminders.cancel.mockResolvedValue(null);
    await expect(svc.cancelReminder('u', 'c')).resolves.toBeNull();
  });

  it('дело перенесли — напоминание следом; местное время читается в поясе человека; сбой не мешает переносу', async () => {
    const { svc, reminders } = make();
    await svc.taskMoved('u', 't', '2027-01-15T10:00:00');
    await svc.taskMoved('u', 't', '2027-01-15T10:00:00+05:00', '2027-01-15');
    expect(reminders.moved.mock.calls).toEqual([
      ['u', 't', new Date('2027-01-15T07:00:00Z'), undefined], ['u', 't', new Date('2027-01-15T05:00:00Z'), '2027-01-15'],
    ]);
    reminders.moved.mockRejectedValue(new Error('база'));
    await expect(svc.taskMoved('u', 't', '2027-01-15T10:00:00')).resolves.toBeUndefined();
  });
});
