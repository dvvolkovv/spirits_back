/**
 * Местное время человека ↔ момент. До 28.12.2026 пояс продукта был прибит:
 * «+05:00» в календаре, делах и лаунчере, и «встреча в 15:00» москвича
 * записывалась на 13:00 по Москве. Смещение считается на дату события — в зонах
 * с летним временем у июля и декабря оно разное.
 */
export const DEFAULT_TZ = 'Asia/Yekaterinburg';

const HAS_OFFSET = /[zZ]$|[+-]\d{2}:?\d{2}$/;
const TZ_NAME = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/;

export function isValidTz(v: unknown): v is string {
  if (typeof v !== 'string' || !TZ_NAME.test(v)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: v }); return true; } catch { return false; }
}

/** Создание форматтера дорогое (доли миллисекунды), а рутина переводит сотни дат за раз. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Местные часы как Date: читать через getUTC*. */
export function wallClock(d: Date, tz: string = DEFAULT_TZ): Date {
  const p = formatter(tz).formatToParts(d);
  const g = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return new Date(Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')));
}

function offsetMinutes(ms: number, tz: string): number {
  return Math.round((wallClock(new Date(ms), tz).getTime() - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** «2026-07-20T15:00:00» в поясе tz → момент. Строка со смещением — уже момент. */
export function localToInstant(naive: string, tz: string = DEFAULT_TZ): Date {
  if (HAS_OFFSET.test(naive)) return new Date(naive);
  const asUtc = new Date(`${naive}Z`).getTime();
  if (Number.isNaN(asUtc)) return new Date(NaN);
  // Два шага: смещение берём в первом приближении, затем уточняем — возле
  // перевода часов смещение «как будто UTC» и настоящее разные.
  const first = offsetMinutes(asUtc, tz);
  const second = offsetMinutes(asUtc - first * 60_000, tz);
  const at = asUtc - second * 60_000;
  if (offsetMinutes(at, tz) === second) return new Date(at);
  // Такого часа нет (часы перевели вперёд) — сдвигаем вперёд: меньшее из смещений.
  return new Date(asUtc - Math.min(first, second) * 60_000);
}

/** Момент → «YYYY-MM-DDTHH:MM:SS» в поясе tz. */
export function instantToLocal(d: Date, tz: string = DEFAULT_TZ): string {
  return wallClock(d, tz).toISOString().slice(0, 19);
}

export function localDay(d: Date, tz: string = DEFAULT_TZ): string {
  return instantToLocal(d, tz).slice(0, 10);
}

function fmtOffset(min: number, colon: string): string {
  const a = Math.abs(min);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${min < 0 ? '-' : '+'}${p(Math.floor(a / 60))}${colon}${p(a % 60)}`;
}

/** Местное время со смещением пояса: «2026-07-20T15:00:00+03:00». Неразборчивое — как есть. */
export function offsetIso(naive: string, tz: string = DEFAULT_TZ): string {
  if (HAS_OFFSET.test(naive)) return naive;
  const at = localToInstant(naive, tz).getTime();
  if (Number.isNaN(at)) return naive;
  return `${naive}${fmtOffset(Math.round((new Date(`${naive}Z`).getTime() - at) / 60_000), ':')}`;
}

/**
 * VTIMEZONE для ICS. Переводы часов — за год события и следующий: отдельными
 * правилами на каждую дату, без RRULE (правила перевода зоны нам неизвестны,
 * только сами смещения).
 */
export function vtimezone(tz: string, around: Date): string {
  const DAY = 86_400_000;
  const from = Date.UTC(around.getUTCFullYear(), 0, 1);
  const base = offsetMinutes(from, tz);
  const rule = (kind: string, at: string, a: number, b: number) =>
    [`BEGIN:${kind}`, `DTSTART:${at}`, `TZOFFSETFROM:${fmtOffset(a, '')}`, `TZOFFSETTO:${fmtOffset(b, '')}`, `END:${kind}`];
  const lines = ['BEGIN:VTIMEZONE', `TZID:${tz}`, ...rule('STANDARD', '19700101T000000', base, base)];
  const std = Math.min(base, offsetMinutes(from + 182 * DAY, tz));
  for (let t = from, prev = base; t < from + 2 * 366 * DAY; t += DAY) {
    const next = offsetMinutes(t + DAY, tz);
    if (next === prev) continue;
    let lo = t; let hi = t + DAY;
    while (hi - lo > 60_000) {
      const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
      if (offsetMinutes(mid, tz) === prev) lo = mid; else hi = mid;
    }
    // DTSTART правила — местное время по СТАРОМУ смещению (RFC 5545).
    const at = new Date(hi + prev * 60_000).toISOString().slice(0, 19).replace(/[-:]/g, '');
    lines.push(...rule(next > std ? 'DAYLIGHT' : 'STANDARD', at, prev, next));
    prev = next;
  }
  return [...lines, 'END:VTIMEZONE'].join('\r\n');
}

/** Время глазами человека — для модели: от своего (UTC) она ошибалась в «сегодня» и сроках. Незнакомый пояс — бросок. */
export function userTimeBlock(tz: string, now: Date = new Date()): string {
  const local = new Intl.DateTimeFormat('ru-RU', { timeZone: tz, dateStyle: 'full', timeStyle: 'short' }).format(now);
  return `--- Время пользователя ---\nСейчас у пользователя: ${local} (часовой пояс ${tz}).\n` +
    'Считай «сегодня», «завтра», сроки и дедлайны от ЭТОГО времени, а не от своего системного.';
}
