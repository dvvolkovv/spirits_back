import { CHAT_TOOLS, validateProposedEvent } from './chat-tools';

describe('validateProposedEvent', () => {
  it('kind=task: always ok, even with nothing set', () => {
    expect(validateProposedEvent({ kind: 'task' })).toEqual({ ok: true });
  });

  it('kind=task: ok even with datetime/recurrence/dates all set (ignored)', () => {
    expect(
      validateProposedEvent({
        kind: 'task',
        datetime: '2026-08-17T09:00:00',
        recurrence: { freq: 'daily', count: 5 },
        dates: ['2026-08-17T09:00:00', '2026-08-18T09:00:00'],
      }),
    ).toEqual({ ok: true });
  });

  it('kind=event: rejects 0 time-specs', () => {
    const r = validateProposedEvent({ kind: 'event' });
    expect(r.ok).toBe(false);
  });

  it('kind=event: accepts a single plain datetime', () => {
    expect(validateProposedEvent({ kind: 'event', datetime: '2026-08-17T09:45:00' })).toEqual({ ok: true });
  });

  it('kind=event: rejects 2 time-specs (datetime + dates together)', () => {
    const r = validateProposedEvent({
      kind: 'event',
      datetime: '2026-08-17T09:45:00',
      dates: ['2026-08-19T09:00:00'],
    });
    expect(r.ok).toBe(false);
  });

  it('kind=event: rejects 2 time-specs (recurrence + dates together)', () => {
    const r = validateProposedEvent({
      kind: 'event',
      datetime: '2026-08-17T09:45:00',
      recurrence: { freq: 'weekly', count: 10 },
      dates: ['2026-08-19T09:00:00'],
    });
    expect(r.ok).toBe(false);
  });

  it('kind=event: accepts recurrence+count paired with datetime (does not double-count as 2 specs)', () => {
    expect(
      validateProposedEvent({
        kind: 'event',
        datetime: '2026-08-17T09:45:00',
        recurrence: { freq: 'weekly', byDay: ['MO', 'TU', 'WE', 'TH', 'FR'], count: 10 },
      }),
    ).toEqual({ ok: true });
  });

  it('kind=event: accepts recurrence+until paired with datetime', () => {
    expect(
      validateProposedEvent({
        kind: 'event',
        datetime: '2026-08-17T09:45:00',
        recurrence: { freq: 'weekly', until: '2026-08-21' },
      }),
    ).toEqual({ ok: true });
  });

  it('kind=event: rejects recurrence without datetime', () => {
    const r = validateProposedEvent({ kind: 'event', recurrence: { freq: 'daily', count: 3 } });
    expect(r.ok).toBe(false);
  });

  it('kind=event: rejects recurrence with neither count nor until', () => {
    const r = validateProposedEvent({ kind: 'event', datetime: '2026-08-17T09:45:00', recurrence: { freq: 'daily' } });
    expect(r.ok).toBe(false);
  });

  it('kind=event: rejects recurrence with both count and until', () => {
    const r = validateProposedEvent({
      kind: 'event',
      datetime: '2026-08-17T09:45:00',
      recurrence: { freq: 'daily', count: 3, until: '2026-08-21' },
    });
    expect(r.ok).toBe(false);
  });

  it('kind=event: rejects count=0', () => {
    const r = validateProposedEvent({ kind: 'event', datetime: '2026-08-17T09:45:00', recurrence: { freq: 'daily', count: 0 } });
    expect(r.ok).toBe(false);
  });

  it('kind=event: rejects count=101', () => {
    const r = validateProposedEvent({ kind: 'event', datetime: '2026-08-17T09:45:00', recurrence: { freq: 'daily', count: 101 } });
    expect(r.ok).toBe(false);
  });

  it('kind=event: accepts count=100 (boundary)', () => {
    expect(
      validateProposedEvent({ kind: 'event', datetime: '2026-08-17T09:45:00', recurrence: { freq: 'daily', count: 100 } }),
    ).toEqual({ ok: true });
  });

  it('kind=event: accepts dates with <=100 entries', () => {
    const dates = Array.from({ length: 100 }, (_, i) => `2026-08-${String((i % 28) + 1).padStart(2, '0')}T09:00:00`);
    expect(validateProposedEvent({ kind: 'event', dates })).toEqual({ ok: true });
  });

  it('kind=event: rejects dates with >100 entries', () => {
    const dates = Array.from({ length: 101 }, (_, i) => `2026-08-${String((i % 28) + 1).padStart(2, '0')}T09:00:00`);
    const r = validateProposedEvent({ kind: 'event', dates });
    expect(r.ok).toBe(false);
  });

  it('kind=event: rejects empty dates array', () => {
    const r = validateProposedEvent({ kind: 'event', dates: [] });
    expect(r.ok).toBe(false);
  });

  // Огромный шаг вешал процесс на расчёте следующего раза, а негодное время роняло чтение всех встреч.
  describe.each(['task', 'event'] as const)('kind=%s: шаг и время', (kind) => {
    const check = (o: any) => validateProposedEvent({ kind, ...o }) as any;
    const at = '2027-01-14T09:00:00';

    it.each([0, -1, 1.5, 367, 1e9, '2'])('шаг %p — отказ', (interval) => {
      expect(check({ datetime: at, recurrence: { freq: 'daily', count: 3, interval } }).error).toContain('recurrence.interval');
    });

    it.each([1, 2, 366, null, undefined])('шаг %p годится', (interval) => {
      expect(check({ datetime: at, recurrence: { freq: 'daily', count: 3, interval } })).toEqual({ ok: true });
    });

    it.each(['2027-01-14T9:00:00', '2027-01-14 09:00', '2027-01-14T25:00:00', '14.01.2027', 'завтра в 9'])('время «%s» — отказ', (bad) => {
      expect(check({ datetime: bad }).error).toContain('YYYY-MM-DDTHH:MM:SS');
      expect(check({ dates: [at, bad] }).error).toContain('YYYY-MM-DDTHH:MM:SS');
    });

    it.each([at, '2027-01-14T09:00', '2027-01-14T09:00:00+03:00', '2027-01-14T09:00:00Z', '2027-01-14T09:00:00.000Z', '2027-01-14'])('время «%s» годится', (good) => {
      expect(check({ datetime: good })).toEqual({ ok: true });
    });
  });
});

/**
 * Куда попадает принятое «дело» (kind="task").
 *
 * Описание обещало «Мои дела» — это список задач Яндекс.Календаря, а дела туда
 * не пишутся: с bd12e15 они уходят в задачи Taler ID, без него — во внутренний
 * список Linkeon, которого в веб-кабинете нет. Ассистент называл человеку
 * раздел, где дело не найти.
 */
describe('propose_calendar_event: куда попадает дело', () => {
  const description = () => CHAT_TOOLS.find((t) => t.name === 'propose_calendar_event')!.description;

  it('не обещает «Мои дела»', () => {
    expect(description()).not.toContain('Мои дела');
  });

  it('называет, куда уходит дело, и что в веб-кабинете его не видно', () => {
    const d = description().replace(/\s+/g, ' ');
    expect(d).toMatch(/задачи Taler ID/);
    expect(d).toMatch(/в веб-кабинете этого списка нет/);
  });

  it('календарь — не условие: встречу без него хранит Linkeon и напоминает', () => {
    const d = description().replace(/\s+/g, ' ');
    expect(d).toMatch(/без календаря встречу хранит Linkeon и напоминает за 30 минут/);
    expect(d).toMatch(/Делу со временем Linkeon напомнит в этот час/);
    expect(d).toMatch(/no_channel=true — напомнить некуда/);
  });
});
