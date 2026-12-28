import { ChatToolsService } from './chat-tools';

/**
 * Время, которое назвал человек, — в его поясе. Пояс неизвестен — инструмент
 * просит ассистента спросить город, а не записывает событие на чужой час.
 */
describe('инструменты календаря: пояс человека', () => {
  function tools(o: { known?: boolean; tz?: string; events?: any[]; existing?: any; knownTz?: string | null } = {}) {
    const calendar = {
      getStatus: jest.fn(async () => ({ connected: false })),
      findConflicts: jest.fn(async () => []),
      saveProposal: jest.fn(async () => 'p1'),
      canRemind: jest.fn(async () => true),
      listEventsLocalRange: jest.fn(async () => o.events ?? []),
    };
    const routines = {
      findByAssistant: jest.fn(async () => o.existing ?? null),
      knownTz: jest.fn(async () => o.knownTz ?? null),
      create: jest.fn(async (_u: string, d: any) => ({ ...d })),
      update: jest.fn(async (_u: string, _id: string, d: any) => ({ ...d })),
    };
    let tz = o.tz ?? 'Asia/Yekaterinburg';
    let known = o.known ?? false;
    const timezones = {
      forUser: jest.fn(async () => ({ tz, known })),
      set: jest.fn(async (_u: string, v: string) => {
        if (!/^[A-Z][a-z]+\/[A-Z]/.test(v)) return false;
        tz = v; known = true; return true;
      }),
    };
    const pg = { query: jest.fn(async () => ({ rows: [], rowCount: 0 })) };
    const svc = new ChatToolsService(
      {} as any, pg as any, {} as any, routines as any, calendar as any, {} as any, {} as any, {} as any, {} as any, timezones as any,
    );
    return { svc, calendar, routines, timezones };
  }
  const at = '2026-07-20T15:00:00';

  it('пояс неизвестен, а время названо — спросить; предложение не создаётся', async () => {
    const { svc, calendar } = tools();
    const r: any = await svc.executeTool('u', 'propose_calendar_event', { title: 'X', datetime: at });
    expect(r).toMatchObject({ ok: false, need_timezone: true });
    expect(r.error).toMatch(/город/);
    // Веб называет пояс в каждом сообщении — тогда спрашивать человека незачем.
    expect(r.error).toContain('«Время пользователя»');
    expect(calendar.saveProposal).not.toHaveBeenCalled();
  });

  it('повтор и набор дат — это тоже время', async () => {
    for (const input of [{ recurrence: { freq: 'daily', count: 3 }, datetime: at }, { dates: [at] }]) {
      const r: any = await tools().svc.executeTool('u', 'propose_calendar_event', { title: 'X', ...input });
      expect(r.need_timezone).toBe(true);
    }
  });

  it('модель прислала пояс — запомнили и создали', async () => {
    const { svc, calendar, timezones } = tools();
    const r: any = await svc.executeTool('u', 'propose_calendar_event', { title: 'X', datetime: at, timezone: 'Europe/Moscow' });
    expect(timezones.set).toHaveBeenCalledWith('u', 'Europe/Moscow');
    expect(r.ok).toBe(true);
    expect(calendar.saveProposal).toHaveBeenCalledTimes(1);
  });

  it('негодный пояс — снова спросить; известный пояс негодным не портится', async () => {
    const bad: any = await tools().svc.executeTool('u', 'propose_calendar_event', { title: 'X', datetime: at, timezone: 'Москва' });
    expect(bad.need_timezone).toBe(true);
    const ok: any = await tools({ known: true }).svc.executeTool('u', 'propose_calendar_event', { title: 'X', datetime: at, timezone: 'Москва' });
    expect(ok.ok).toBe(true);
  });

  it('дело без времени пояса не требует', async () => {
    const { svc, calendar } = tools();
    await svc.executeTool('u', 'propose_calendar_event', { title: 'Купить хлеб', kind: 'task' });
    expect(calendar.saveProposal).toHaveBeenCalledTimes(1);
  });

  it('read_calendar отдаёт время в поясе человека, с летним временем', async () => {
    const { svc } = tools({ known: true, tz: 'Europe/Berlin', events: [{ at: '2026-07-20T12:00:00Z', end: '2026-07-20T13:00:00Z', title: 'X', source: 'y' }] });
    const r: any = await svc.executeTool('u', 'read_calendar', { from: '2026-07-20', to: '2026-07-20' });
    expect(r.events[0]).toMatchObject({ start: '2026-07-20T14:00:00+02:00', end: '2026-07-20T15:00:00+02:00' });
  });

  it('регулярное сообщение: новый — в поясе человека, неизвестен — спросить', async () => {
    const input = { action: 'enable', assistant: '14', hour: 8 };
    const known = tools({ known: true, tz: 'Europe/Moscow' });
    await known.svc.executeTool('u', 'manage_routine', input);
    expect(known.routines.create.mock.calls[0][1].tz).toBe('Europe/Moscow');
    const unknown = tools();
    expect(await unknown.svc.executeTool('u', 'manage_routine', input)).toMatchObject({ ok: false, need_timezone: true });
    expect(unknown.routines.create).not.toHaveBeenCalled();
  });

  it('регулярное сообщение: пояс прежних рутин годится, названный сейчас — главнее', async () => {
    const input = { action: 'enable', assistant: '14', hour: 8 };
    const prev = tools({ knownTz: 'Asia/Dubai' });
    await prev.svc.executeTool('u', 'manage_routine', input);
    expect(prev.routines.create.mock.calls[0][1].tz).toBe('Asia/Dubai');
    const moved = tools({ known: true, existing: { id: 'r', tz: 'Europe/Moscow', sendHour: 8 } });
    await moved.svc.executeTool('u', 'manage_routine', { ...input, timezone: 'Asia/Dubai' });
    expect(moved.routines.update.mock.calls[0][2].tz).toBe('Asia/Dubai');
  });
});
