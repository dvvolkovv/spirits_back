import { CHAT_TOOLS, ChatToolsService } from './chat-tools';

/**
 * Согласиться на «каждый день» легко, а отказаться было негде: ни списка напоминаний, ни отмены в
 * кабинете нет. Отдельный инструмент потребовал бы выката релея (список имён зашит там), поэтому
 * показ и отмена — в manage_routine.
 */
describe('manage_routine: напоминания о делах и встречах', () => {
  const REMINDER = { id: 'r1', title: 'Таблетка', kind: 'task', at: '2027-01-14T15:00:00', repeat: { freq: 'daily' } };
  function make(cancelled: any = { title: 'Таблетка', meetingDeleted: false }) {
    const routines = { list: jest.fn(async () => [{ title: 'Энергия дня', sendHour: 8, days: null, enabled: true, assistantId: '14' }]) };
    const calendar = { listReminders: jest.fn(async () => [REMINDER]), cancelReminder: jest.fn(async (..._a: any[]) => cancelled) };
    const svc = new ChatToolsService({} as any, {} as any, {} as any, routines as any, calendar as any, {} as any, {} as any, {} as any, {} as any);
    return { calendar, call: (input: any): Promise<any> => svc.executeTool('u', 'manage_routine', input) as any };
  }

  it('list — и рутины, и напоминания', async () => {
    const r = await make().call({ action: 'list' });
    expect(r).toMatchObject({ ok: true, routines: [{ title: 'Энергия дня' }], reminders: [REMINDER] });
  });

  it('cancel_reminder снимает по id из списка; встречу удаляет, только если просят', async () => {
    const m = make();
    await expect(m.call({ action: 'cancel_reminder', reminder_id: 'r1' })).resolves.toMatchObject({ ok: true, title: 'Таблетка' });
    expect(m.calendar.cancelReminder).toHaveBeenLastCalledWith('u', 'r1', false);
    await m.call({ action: 'cancel_reminder', reminder_id: 'r1', delete_meeting: true });
    expect(m.calendar.cancelReminder).toHaveBeenLastCalledWith('u', 'r1', true);
  });

  it('нет такого или id не назван — отказ с подсказкой, а не «готово»', async () => {
    const m = make(null);
    await expect(m.call({ action: 'cancel_reminder', reminder_id: 'x' })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('list') });
    await expect(m.call({ action: 'cancel_reminder' })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('list') });
    expect(m.calendar.cancelReminder).toHaveBeenCalledTimes(1);
  });

  it('модель знает об этом из описания', () => {
    const tool = CHAT_TOOLS.find((t) => t.name === 'manage_routine')! as any;
    expect(tool.input_schema.properties.action.enum).toContain('cancel_reminder');
    expect(tool.input_schema.properties).toHaveProperty('reminder_id');
    expect(tool.input_schema.properties).toHaveProperty('delete_meeting');
    expect(tool.description).toMatch(/больше не напоминать/);
    expect(tool.description).toMatch(/удаляется вся серия/);
  });
});
