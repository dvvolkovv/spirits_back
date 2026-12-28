export interface Recurrence {
  freq: 'daily' | 'weekly';
  byDay?: string[];
  interval?: number;
  count?: number;
  until?: string;
}

const DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']; // Date#getDay() index -> RRULE day code
const MAX_ITERATIONS = 366;
/** Больше шага не бывает: interval приходит от модели, а перебор дней растёт вместе с ним. */
export const MAX_INTERVAL = 366;

function stepOf(r: Recurrence): number {
  return Math.min(MAX_INTERVAL, Math.max(1, Math.trunc(Number(r.interval)) || 1));
}

function timePart(naive: string): string {
  const m = /T(\d{2}:\d{2})(:\d{2})?/.exec(naive);
  return m ? `${m[1]}${m[2] ?? ':00'}` : '00:00:00';
}

function datePart(naive: string): string {
  return naive.slice(0, 10);
}

/**
 * Add `days` calendar days to a "YYYY-MM-DD" date string, returned in the same form. Повтор — это
 * календарные даты и местный час: часовой пояс (и летнее время) здесь ни при чём, его применяют
 * уже к готовому вхождению (common/timezone).
 */
function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Day-of-week of a "YYYY-MM-DD" calendar date, independent of any timezone offset: computed from
 * Date.UTC with the date's own y/m/d components.
 */
function dowOf(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Входит ли день (смещение от дня якоря) в повтор — одна проверка на разворот и на следующий срок. */
function matchesDay(r: Recurrence, startDate: string, dayOffset: number): boolean {
  const step = stepOf(r);
  if (r.freq === 'daily') return dayOffset % step === 0;
  const startDow = dowOf(startDate);
  const curDow = dowOf(addDays(startDate, dayOffset));
  const dayMatches = r.byDay && r.byDay.length > 0 ? r.byDay.includes(DOW[curDow]) : curDow === startDow;
  // RFC 5545 counts WEEKLY INTERVAL in WKST (Monday-default) weeks, NOT in 7-day windows
  // from DTSTART. Bucket by whole Monday-weeks between this date and the start so INTERVAL>1
  // agrees with how Yandex actually expands the RRULE. `(dow+6)%7` = days since Monday.
  const weekIndex = Math.round((dayOffset - ((curDow + 6) % 7) + ((startDow + 6) % 7)) / 7);
  return dayMatches && weekIndex % step === 0;
}

/**
 * Первое вхождение повтора строго после `after` — местное время, как у якоря. Разворот ниже
 * кончается через 366 дней, а ежедневное напоминание должно приходить и на второй год. null —
 * вхождений больше нет (count, until) или правило пустое.
 */
export function nextOccurrence(anchor: string, r: Recurrence, after: string): string | null {
  const startDate = datePart(anchor);
  const time = timePart(anchor);
  const span = (r.freq === 'daily' ? 1 : 7) * stepOf(r);
  const passed = Math.round((Date.parse(`${datePart(after)}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000);
  // С count считаем с начала, без него — сразу от нужного дня. Дальше полного шага и недели искать нечего.
  const first = r.count ? 0 : Math.max(0, passed);
  const last = Math.max(0, passed) + span + 7;
  let seen = 0;
  for (let k = first; k <= last; k++) {
    if (!matchesDay(r, startDate, k)) continue;
    const day = addDays(startDate, k);
    if (r.until && day > r.until.slice(0, 10)) return null;
    const at = `${day}T${time}`;
    if (at > after) return at;
    if (r.count && ++seen >= r.count) return null;
  }
  return null;
}

export function expandOccurrences(e: { datetime?: string; recurrence?: Recurrence; dates?: string[] }): string[] {
  if (e.dates && e.dates.length > 0) {
    return [...e.dates].sort((a, b) => a.localeCompare(b)).slice(0, 100);
  }

  if (e.recurrence && e.datetime) {
    const { count, until } = e.recurrence;
    const startDate = datePart(e.datetime);
    const time = timePart(e.datetime);

    const out: string[] = [];
    for (let dayOffset = 0; dayOffset < MAX_ITERATIONS; dayOffset++) {
      const curDateStr = addDays(startDate, dayOffset);
      if (matchesDay(e.recurrence, startDate, dayOffset)) {
        // until включительно; обе даты — "YYYY-MM-DD", строки сравниваются как даты.
        if (until && curDateStr > until.slice(0, 10)) break;
        out.push(`${curDateStr}T${time}`);
        if (count && out.length >= count) break;
      }
    }
    return out.slice(0, 366);
  }

  if (e.datetime) return [e.datetime];
  return [];
}
