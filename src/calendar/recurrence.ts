export interface Recurrence {
  freq: 'daily' | 'weekly';
  byDay?: string[];
  interval?: number;
  count?: number;
  until?: string;
}

const DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']; // Date#getDay() index -> RRULE day code
const MAX_ITERATIONS = 366;

function timePart(naive: string): string {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(naive);
  return m ? m[1] : '00:00:00';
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

export function expandOccurrences(e: { datetime?: string; recurrence?: Recurrence; dates?: string[] }): string[] {
  if (e.dates && e.dates.length > 0) {
    return [...e.dates].sort((a, b) => a.localeCompare(b)).slice(0, 100);
  }

  if (e.recurrence && e.datetime) {
    const { freq, byDay, interval, count, until } = e.recurrence;
    const step = interval && interval > 1 ? interval : 1;
    const startDate = datePart(e.datetime);
    const time = timePart(e.datetime);
    const startDow = dowOf(startDate);

    const out: string[] = [];
    for (let dayOffset = 0; dayOffset < MAX_ITERATIONS; dayOffset++) {
      const curDateStr = addDays(startDate, dayOffset);
      const curDow = dowOf(curDateStr);
      let matches = false;
      if (freq === 'daily') {
        matches = dayOffset % step === 0;
      } else {
        // weekly
        const dayCode = DOW[curDow];
        const dayMatches = byDay && byDay.length > 0 ? byDay.includes(dayCode) : curDow === startDow;
        // RFC 5545 counts WEEKLY INTERVAL in WKST (Monday-default) weeks, NOT in 7-day windows
        // from DTSTART. Bucket by whole Monday-weeks between this date and the start so INTERVAL>1
        // agrees with how Yandex actually expands the RRULE. `(dow+6)%7` = days since Monday.
        const weekIndex = Math.round((dayOffset - ((curDow + 6) % 7) + ((startDow + 6) % 7)) / 7);
        matches = dayMatches && weekIndex % step === 0;
      }
      if (matches) {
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
