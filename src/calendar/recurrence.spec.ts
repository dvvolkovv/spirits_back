import { expandOccurrences, nextOccurrence, Recurrence } from './recurrence';
describe('expandOccurrences', () => {
  it('weekly MO-FR count:10 from Mon 2026-08-17 → 17-21 & 24-28 Aug at 09:45', () => {
    const occ = expandOccurrences({ datetime: '2026-08-17T09:45:00',
      recurrence: { freq: 'weekly', byDay: ['MO','TU','WE','TH','FR'], count: 10 } });
    expect(occ).toHaveLength(10);
    expect(occ[0]).toBe('2026-08-17T09:45:00');
    expect(occ[4]).toBe('2026-08-21T09:45:00');
    expect(occ[5]).toBe('2026-08-24T09:45:00');
    expect(occ[9]).toBe('2026-08-28T09:45:00');
  });
  it('weekly with until (inclusive)', () => {
    const occ = expandOccurrences({ datetime: '2026-08-17T09:45:00',
      recurrence: { freq: 'weekly', byDay: ['MO','TU','WE','TH','FR'], until: '2026-08-21' } });
    expect(occ).toHaveLength(5);
    expect(occ[4]).toBe('2026-08-21T09:45:00');
  });
  it('daily interval 2, count 3', () => {
    const occ = expandOccurrences({ datetime: '2026-08-17T10:00:00',
      recurrence: { freq: 'daily', interval: 2, count: 3 } });
    expect(occ).toEqual(['2026-08-17T10:00:00','2026-08-19T10:00:00','2026-08-21T10:00:00']);
  });
  it('weekly interval 2 buckets by WKST (Monday) weeks, not 7-day windows from DTSTART', () => {
    // DTSTART Wed 2026-08-19, every 2nd week on Mon+Wed. Mon 2026-08-24 is in the NEXT
    // Monday-week (interval-skipped) — it must NOT be emitted (matches Yandex's RRULE).
    const occ = expandOccurrences({ datetime: '2026-08-19T10:00:00',
      recurrence: { freq: 'weekly', byDay: ['MO','WE'], interval: 2, count: 4 } });
    expect(occ).toContain('2026-08-19T10:00:00'); // Wed, week 0
    expect(occ).not.toContain('2026-08-24T10:00:00'); // Mon, week 1 — skipped by interval 2
    expect(occ).toContain('2026-08-31T10:00:00'); // Mon, week 2 — emitted
    expect(occ).toContain('2026-09-02T10:00:00'); // Wed, week 2
  });
  it('until включает последний день; переход месяца и года — по календарю', () => {
    expect(expandOccurrences({ datetime: '2026-12-30T23:30:00', recurrence: { freq: 'daily', until: '2027-01-01' } }))
      .toEqual(['2026-12-30T23:30:00', '2026-12-31T23:30:00', '2027-01-01T23:30:00']);
  });
  it('explicit dates sorted', () => {
    expect(expandOccurrences({ dates: ['2026-08-19T09:00:00','2026-08-17T09:00:00'] }))
      .toEqual(['2026-08-17T09:00:00','2026-08-19T09:00:00']);
  });
  it('single datetime', () => {
    expect(expandOccurrences({ datetime: '2026-08-17T09:00:00' })).toEqual(['2026-08-17T09:00:00']);
  });
  it('empty on nothing', () => { expect(expandOccurrences({})).toEqual([]); });
});

/** Следующий срок повтора: разворот останавливается на 366 днях, а напоминание — нет. */
describe('nextOccurrence', () => {
  const at = '2026-08-17T09:45:00'; // понедельник
  it('бесконечный повтор не кончается через год; шаг держится от якоря', () => {
    expect(nextOccurrence(at, { freq: 'daily' }, '2029-08-17T09:45:00')).toBe('2029-08-18T09:45:00');
    // 17.08.2026 + 2k дней: 18.08.2029 — день 1097, нечётный; следующий чётный — 1098.
    expect(nextOccurrence(at, { freq: 'daily', interval: 2 }, '2029-08-17T09:45:00')).toBe('2029-08-19T09:45:00');
  });
  it('строго после: сам срок уже прошёл, а раньше якоря — первый срок', () => {
    expect(nextOccurrence(at, { freq: 'daily' }, at)).toBe('2026-08-18T09:45:00');
    expect(nextOccurrence(at, { freq: 'daily' }, '2026-08-17T09:44:59')).toBe(at);
    expect(nextOccurrence(at, { freq: 'daily' }, '2020-01-01T00:00:00')).toBe(at);
  });
  it('count и until соблюдаются', () => {
    expect(nextOccurrence(at, { freq: 'daily', count: 3 }, '2026-08-18T09:45:00')).toBe('2026-08-19T09:45:00');
    expect(nextOccurrence(at, { freq: 'daily', count: 3 }, '2026-08-19T09:45:00')).toBeNull();
    expect(nextOccurrence(at, { freq: 'daily', until: '2026-08-19' }, '2026-08-18T09:45:00')).toBe('2026-08-19T09:45:00');
    expect(nextOccurrence(at, { freq: 'daily', until: '2026-08-19' }, '2026-08-19T09:45:00')).toBeNull();
  });
  it('шаг и count приходят от модели: чем бы они ни были, считаем быстро', () => {
    expect(nextOccurrence(at, { freq: 'daily', interval: 1e6 }, at)).toBe('2027-08-18T09:45:00'); // не больше 366
    const t = Date.now();
    expect(nextOccurrence(at, { freq: 'weekly', byDay: ['XX'], count: 1e6 }, at)).toBeNull();
    expect(Date.now() - t).toBeLessThan(500);
  });
  it('совпадает с разворотом на каждом шаге — любое правило', () => {
    const rules: Recurrence[] = [
      { freq: 'daily' }, { freq: 'daily', interval: 3, count: 20 }, { freq: 'weekly' }, { freq: 'weekly', interval: 2 },
      { freq: 'weekly', byDay: ['MO', 'WE', 'FR'] }, { freq: 'weekly', byDay: ['SU', 'MO'], interval: 2 },
      { freq: 'weekly', byDay: ['TH'], interval: 3, count: 5 }, { freq: 'weekly', byDay: ['SA'], until: '2026-12-31' },
    ];
    for (const start of [at, '2026-08-19T23:30:00', '2026-08-23T00:00:00']) {
      for (const r of rules) {
        const all = expandOccurrences({ datetime: start, recurrence: r });
        expect(nextOccurrence(start, r, '2026-01-01T00:00:00')).toBe(all[0]);
        for (let i = 1; i < all.length; i++) expect(nextOccurrence(start, r, all[i - 1])).toBe(all[i]);
      }
    }
  });
  it('время без секунд («15:00» от модели) не превращается в полночь', () => {
    expect(nextOccurrence('2026-08-17T15:00', { freq: 'daily' }, '2026-08-17T15:00:00')).toBe('2026-08-18T15:00:00');
    expect(expandOccurrences({ datetime: '2026-08-17T15:00', recurrence: { freq: 'daily', count: 1 } })).toEqual(['2026-08-17T15:00:00']);
  });
  it('правило без единого дня — null, а не бесконечный цикл', () => {
    expect(nextOccurrence(at, { freq: 'weekly', byDay: ['XX'] }, at)).toBeNull();
  });
});
