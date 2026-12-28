import { ReminderTargetService } from './reminder-target.service';

/** Дело, о котором напоминание: что с ним сейчас и как его закрыть — где бы оно ни лежало. */
describe('ReminderTargetService', () => {
  const REF = '22222222-2222-4222-a222-222222222222';
  // 02:00 по Москве — в UTC ещё вчерашний день: на этом Linkeon и Taler ID считают дату вхождения по-разному.
  const night: any = { userId: 'u', source: 'linkeon_task', refUid: REF, anchor: '2027-01-10T02:00:00', occurrence: '2027-01-15T02:00:00', tz: 'Europe/Moscow', recurrence: { freq: 'daily' } };
  function make() {
    const tasks = { getState: jest.fn(async (..._a: any[]): Promise<any> => ({ state: 'open', title: 'X' })), setDone: jest.fn(async (..._a: any[]) => {}) };
    const talerid = { taskState: jest.fn(async (..._a: any[]): Promise<any> => null), setTaskStatus: jest.fn(async (..._a: any[]) => ({ ok: true })) };
    const calendar = { onWrite: jest.fn() };
    return { svc: new ReminderTargetService(tasks as any, talerid as any, calendar as any), tasks, talerid, calendar };
  }

  it('рутина Linkeon — по местному дню, Taler ID — по дате UTC', async () => {
    const m = make();
    await m.svc.state(night);
    expect(m.tasks.getState).toHaveBeenCalledWith('u', REF, '2027-01-15');
    await m.svc.state({ ...night, source: 'talerid_task' });
    expect(m.talerid.taskState).toHaveBeenCalledWith('u', REF, '2027-01-14');
  });

  it('разовое дело — без даты вхождения', async () => {
    const m = make();
    await m.svc.state({ ...night, recurrence: null });
    expect(m.tasks.getState).toHaveBeenCalledWith('u', REF, undefined);
    await m.svc.done({ ...night, recurrence: null, source: 'talerid_task' }, '2027-01-15');
    expect(m.talerid.setTaskStatus).toHaveBeenCalledWith('u', REF, 'done', undefined);
  });

  it('встречу и строку без ссылки сверять не с чем — null', async () => {
    const m = make();
    expect(await m.svc.state({ ...night, source: 'linkeon_event' })).toBeNull();
    expect(await m.svc.state({ ...night, refUid: null })).toBeNull();
    expect(m.tasks.getState).not.toHaveBeenCalled();
  });

  it('«Сделано» — за день из кнопки, а не за текущий; день в кабинете обновляется сразу', async () => {
    const m = make();
    expect(await m.svc.done(night, '2027-01-13')).toBe(true);
    expect(m.tasks.setDone).toHaveBeenCalledWith('u', REF, true, '2027-01-13');
    expect(m.calendar.onWrite).toHaveBeenCalledWith('u');
    expect(await m.svc.done({ ...night, source: 'talerid_task' }, '2027-01-13')).toBe(true);
    expect(m.talerid.setTaskStatus).toHaveBeenCalledWith('u', REF, 'done', '2027-01-12');
  });

  it('Taler ID не принял — false', async () => {
    const m = make();
    m.talerid.setTaskStatus.mockResolvedValue({ ok: false });
    expect(await m.svc.done({ ...night, source: 'talerid_task' }, '2027-01-13')).toBe(false);
    expect(m.calendar.onWrite).not.toHaveBeenCalled();
  });
});
