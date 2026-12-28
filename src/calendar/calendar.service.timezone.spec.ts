import { encryptSecret } from './crypto';
import { YandexCalDavConnector } from './caldav';
import { CalendarService, overlaps, parseLocalEnd, parseLocalStart } from './calendar.service';

/**
 * Время человека — в его поясе. До 28.12.2026 календарь считал всех
 * екатеринбуржцами, и «встреча в 15:00» москвича вставала на 13:00 по Москве.
 */
describe('CalendarService: пояс человека', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  function make(o: { tz?: string | null; taler?: boolean; yandex?: boolean; proposals?: any[] } = {}) {
    const pg = {
      query: jest.fn(async (sql: string, _params?: unknown[]): Promise<any> => {
        if (/SELECT state FROM user_id/.test(sql)) return { rows: [{ state: 'active' }] };
        if (/FROM calendar_connections/.test(sql)) {
          return { rows: o.yandex ? [{ base_url: 'https://c', username: 'u', secret_enc: encryptSecret('p'), collection_url: 'https://c/x/' }] : [] };
        }
        if (/FROM calendar_proposals/.test(sql)) return { rows: o.proposals ?? [] };
        return { rows: [] };
      }),
    };
    const store = { getConnection: jest.fn(async () => (o.taler ? { status: 'connected' } : null)) };
    const taler = {
      createEvent: jest.fn(async (_u: string, _e: any, _tz?: string) => ({ created: 1, failed: 0, ids: ['1'] })),
      createTask: jest.fn(async (_u: string, _t: any) => ({ ok: true, uid: 't' })),
    };
    const tasks = { create: jest.fn(async (_u: string, _t: any) => ({ uid: 't' })) };
    const timezones = o.tz === null ? undefined
      : { forUser: jest.fn(async () => ({ tz: o.tz ?? 'Europe/Moscow', known: true })) };
    const svc = new CalendarService(pg as any, store as any, taler as any, tasks as any, undefined, timezones as any);
    return { svc, taler, tasks };
  }

  it('событие уходит в подключённый Яндекс с поясом человека, в Taler ID — тоже', async () => {
    const put = jest.spyOn(YandexCalDavConnector.prototype, 'createEvent').mockResolvedValue({ created: 1, failed: 0, uids: ['1'] });
    await make({ yandex: true }).svc.createEvent('u', { title: 'X', datetime: '2026-07-20T15:00:00' });
    expect(put.mock.calls[0][0].tz).toBe('Europe/Moscow');
    const t = make({ taler: true });
    await t.svc.createEvent('u', { title: 'X', datetime: '2026-07-20T15:00:00' });
    expect(t.taler.createEvent.mock.calls[0][2]).toBe('Europe/Moscow');
  });

  it('чтение периода: день — от местной полуночи до местной полуночи', async () => {
    const { svc } = make();
    const list = jest.spyOn(svc, 'listEvents').mockResolvedValue([]);
    await svc.listEventsLocalRange('u', '2026-07-20', '2026-07-20');
    expect(list.mock.calls[0].slice(1).map((d) => (d as Date).toISOString())).toEqual(['2026-07-19T21:00:00.000Z', '2026-07-20T21:00:00.000Z']);
  });

  it('день перевода часов — 23 часа, а не 24', () => {
    const hours = (parseLocalEnd('2026-03-29', 'Europe/Berlin').getTime() - parseLocalStart('2026-03-29', 'Europe/Berlin').getTime()) / 3_600_000;
    expect(hours).toBe(23);
  });

  it('пересечения считаются по местному времени предложения', async () => {
    const at = { title: 'Созвон', at: '2026-07-20T12:00:00Z', end: '2026-07-20T13:00:00Z', source: 'y', uid: 'c' };
    const p = { title: 'X', datetime: '2026-07-20T15:00:00' };
    expect(overlaps(p, at, 60, 'Europe/Moscow')).toBe(true);
    expect(overlaps(p, at)).toBe(false);
    const { svc } = make();
    jest.spyOn(svc, 'listEvents').mockResolvedValue([at]);
    await expect(svc.findConflicts('u', p)).resolves.toEqual([at]);
  });

  it('дело из предложения: момент — в поясе человека, в том числе в наборе дат', async () => {
    const { svc, tasks } = make();
    await svc.createTaskFromProposal('u', { title: 'X', datetime: '2026-07-20T09:00:00' });
    await svc.createTaskFromProposal('u', { title: 'Y', dates: ['2026-07-21T10:00:00'] });
    expect(tasks.create.mock.calls.map((c) => c[1].due)).toEqual(['2026-07-20T09:00:00+03:00', '2026-07-21T10:00:00+03:00']);
  });

  it('прошедшее предложение определяется по местному времени', async () => {
    jest.useFakeTimers({ now: new Date('2026-07-20T12:30:00Z') });
    // 14:45 по Москве — 11:45Z: прошло 45 минут, ещё показываем; по Екатеринбургу было бы 09:45Z — уже нет.
    const { svc } = make({ proposals: [{ id: 'p', event: { title: 'X', datetime: '2026-07-20T14:45:00' }, kind: 'event' }] });
    await expect(svc.listPendingProposals('u')).resolves.toHaveLength(1);
  });

  it('быстрая запись фразой: «сейчас», справочник дат, срок и ответ — в поясе человека', async () => {
    // 20:30Z — в Москве ещё 20-е (23:30), в Екатеринбурге уже 21-е.
    jest.useFakeTimers({ now: new Date('2026-07-20T20:30:00Z') });
    const { svc, tasks } = make();
    const llm = jest.spyOn(svc as any, 'llmJson').mockResolvedValue(JSON.stringify({
      intent: 'add', kind: 'task', title: 'Позвонить', date: '2026-07-21', time: '09:00', deadline: '2026-07-21T18:00:00',
    }));
    const r = await svc.quickAddFromText('u', 'завтра в 9 позвонить, до 18');
    const prompt = String(llm.mock.calls[0][0]);
    expect(prompt).toContain('2026-07-20T23:30:00+03:00 (Europe/Moscow)');
    expect(prompt).toContain('2026-07-20 — понедельник — сегодня');
    expect(prompt).not.toContain('Yekaterinburg');
    expect(tasks.create.mock.calls[0][1]).toMatchObject({ due: '2026-07-21T09:00:00+03:00', deadline: '2026-07-21T18:00:00+03:00' });
    expect(r).toMatchObject({ status: 'created', whenText: 'завтра 09:00' });
  });

  it('рутина фразой: ближайшее вхождение — по местным часам', async () => {
    jest.useFakeTimers({ now: new Date('2026-07-20T05:30:00Z') });   // Москва 08:30, Екатеринбург 10:30
    const { svc, tasks } = make();
    jest.spyOn(svc as any, 'llmJson').mockResolvedValue(JSON.stringify({ intent: 'add', title: 'Зарядка', time: '09:00', recurrence: { freq: 'daily' } }));
    await svc.quickAddFromText('u', 'каждый день в 9 зарядка');
    expect(tasks.create.mock.calls[0][1].due).toBe('2026-07-20T09:00:00+03:00');
  });

  it('пояса нет — прежний Екатеринбург', async () => {
    const { svc, tasks } = make({ tz: null });
    await svc.createTaskFromProposal('u', { title: 'X', datetime: '2026-07-20T09:00:00' });
    expect(tasks.create.mock.calls[0][1].due).toBe('2026-07-20T09:00:00+05:00');
  });
});
