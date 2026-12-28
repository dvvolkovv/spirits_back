import { DEFAULT_TZ, instantToLocal, isValidTz, localDay, localToInstant, offsetIso, userTimeBlock, vtimezone, wallClock } from './timezone';

describe('пояс человека', () => {
  it('по умолчанию — Екатеринбург, как было прибито', () => {
    expect(DEFAULT_TZ).toBe('Asia/Yekaterinburg');
    expect(localToInstant('2026-07-20T15:00:00').toISOString()).toBe('2026-07-20T10:00:00.000Z');
    expect(offsetIso('2026-07-20T15:00:00')).toBe('2026-07-20T15:00:00+05:00');
  });
  it('Москва: 15:00 — это 12:00 UTC', () => {
    expect(localToInstant('2026-07-20T15:00:00', 'Europe/Moscow').toISOString()).toBe('2026-07-20T12:00:00.000Z');
  });
  it('летнее время: смещение — на дату события, а не на сегодня', () => {
    expect(localToInstant('2026-07-01T09:00:00', 'Europe/Berlin').toISOString()).toBe('2026-07-01T07:00:00.000Z');
    expect(localToInstant('2026-12-01T09:00:00', 'Europe/Berlin').toISOString()).toBe('2026-12-01T08:00:00.000Z');
    expect(offsetIso('2026-12-01T09:00:00', 'Europe/Berlin')).toBe('2026-12-01T09:00:00+01:00');
    expect(offsetIso('2026-07-01T09:00:00', 'America/New_York')).toBe('2026-07-01T09:00:00-04:00');
  });
  it('несуществующий час перевода — час вперёд, не NaN', () => {
    expect(localToInstant('2026-03-29T02:30:00', 'Europe/Berlin').toISOString()).toBe('2026-03-29T01:30:00.000Z');
    // Западнее Гринвича первое приближение попадало уже за перевод, и час уезжал назад.
    expect(localToInstant('2026-03-08T02:30:00', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });
  it('offsetIso называет тот же момент, что localToInstant, — и в несуществующий час', () => {
    for (const [at, tz] of [['2026-03-08T02:30:00', 'America/New_York'], ['2026-03-29T02:30:00', 'Europe/Berlin'],
      ['2026-10-25T02:30:00', 'Europe/Berlin'], ['2026-11-01T01:30:00', 'America/New_York'], ['2026-07-20T15:00:00', 'Asia/Kolkata']]) {
      expect(new Date(offsetIso(at, tz)).getTime()).toBe(localToInstant(at, tz).getTime());
    }
  });
  it('неразборчивое время offsetIso отдаёт как есть, а не бросает', () => {
    for (const bad of ['18:00', 'null', 'завтра']) expect(offsetIso(bad, 'Europe/Moscow')).toBe(bad);
  });
  it('строка со смещением — уже момент, пояс не применяется', () => {
    expect(localToInstant('2026-07-20T15:00:00+03:00', 'Asia/Tokyo').toISOString()).toBe('2026-07-20T12:00:00.000Z');
    expect(localToInstant('2026-07-20T12:00:00Z', 'Asia/Tokyo').toISOString()).toBe('2026-07-20T12:00:00.000Z');
  });
  it('обратно: момент → местное время и день; полночь — 00, а не 24', () => {
    const d = new Date('2026-07-19T21:00:00Z');
    expect(instantToLocal(d, 'Europe/Moscow')).toBe('2026-07-20T00:00:00');
    expect(localDay(d, 'Europe/Moscow')).toBe('2026-07-20');
    expect(localDay(d, 'Europe/Berlin')).toBe('2026-07-19');
  });
  it('wallClock: местные часы читаются через getUTC*', () => {
    const w = wallClock(new Date('2026-07-19T21:30:00Z'), 'Europe/Moscow');
    expect([w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes()]).toEqual([20, 0, 30]);
  });
  it('проверка пояса: IANA — да, мусор и инъекция — нет', () => {
    for (const ok of ['Europe/Moscow', 'America/Argentina/Buenos_Aires', 'UTC']) expect(isValidTz(ok)).toBe(true);
    for (const bad of ['', 'Moscow', '+03:00', 'Europe/Nowhere', 'Europe/Moscow\r\nX:1', null, 5]) expect(isValidTz(bad)).toBe(false);
  });
  it('VTIMEZONE: без перевода — одно правило, с переводом — летнее и зимнее', () => {
    const msk = vtimezone('Europe/Moscow', new Date('2026-07-01T00:00:00Z'));
    expect(msk).toContain('TZID:Europe/Moscow');
    expect(msk).toContain('TZOFFSETTO:+0300');
    expect(msk).not.toContain('BEGIN:DAYLIGHT');
    const berlin = vtimezone('Europe/Berlin', new Date('2026-07-01T00:00:00Z'));
    expect(berlin).toContain('BEGIN:DAYLIGHT\r\nDTSTART:20260329T020000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200');
    expect(berlin).toContain('BEGIN:STANDARD\r\nDTSTART:20261025T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100');
  });
});

it('userTimeBlock: местное время, пояс и от чего считать «завтра»', () => {
  const b = userTimeBlock('Europe/Moscow', new Date('2027-01-14T06:05:00Z'));
  expect(b).toContain('Сейчас у пользователя: четверг, 14 января 2027');
  expect(b).toContain('09:05 (часовой пояс Europe/Moscow)');
  expect(b).toMatch(/«завтра»/);
});
