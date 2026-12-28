import { EVENT_REMINDER_MIN, ProposedEvent } from '../calendar/calendar.types';
import type { ProposalResult } from '../calendar/proposal-accept';
import type { Reminder } from '../calendar/reminders.service';
import { instantToLocal } from '../common/timezone';
import { SECTION_PATHS } from '../platform-kb/section-links';
import { tgLocale, tgText } from './tg-i18n';

/** Начало строки system с напоминанием в tg_bot_messages — в отличие от «ход упал: …». */
export const REMINDER_PREFIX = 'напоминание: ';

const CABINET = (process.env.BACKEND_URL || 'https://my.linkeon.io').replace(/\/$/, '');
const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
/** Понедельник: от него берутся названия дней недели. */
const MONDAY = Date.UTC(2026, 0, 5);
const DAY_MS = 86_400_000;

/** Местное время как Date в UTC: форматируем с timeZone 'UTC', пояс уже учтён. */
const wall = (naive: string) => new Date(`${naive.length === 16 ? `${naive}:00` : naive.slice(0, 19)}Z`);

const intl = (lang: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(tgLocale(lang), { ...o, timeZone: 'UTC' });
/** Время — везде 24-часовое, как в кабинете. */
const hhmm = (d: Date) => d.toISOString().slice(11, 16);

interface Card {
  event: Omit<ProposedEvent, 'datetime'> & { datetime?: string };
  kind?: 'event' | 'task';
  conflicts?: { title: string; at: string }[];
  timezone?: string;
}

/** «завтра, вторник, 29 декабря, 09:00»; повтор — правилом, набор дат — первыми тремя. nowLocal — местное время человека. */
export function whenText(lang: string, e: Card['event'], nowLocal: string): string {
  const year = nowLocal.slice(0, 4);
  const day = (d: Date, o: Intl.DateTimeFormatOptions) =>
    intl(lang, { ...o, ...(d.toISOString().slice(0, 4) === year ? {} : { year: 'numeric' }) }).format(d);

  if (e.dates?.length) {
    const shown = e.dates.slice(0, 3).map((d) => `${intl(lang, { day: 'numeric', month: 'short' }).format(wall(d))}, ${hhmm(wall(d))}`);
    return shown.join('; ') + (e.dates.length > 3 ? ` (+${e.dates.length - 3})` : '');
  }
  const start = e.datetime ? wall(e.datetime) : null;
  if (!start || Number.isNaN(start.getTime())) return '';
  const time = hhmm(start);
  const r = e.recurrence;
  if (r) {
    const n = r.interval && r.interval > 1 ? r.interval : 1;
    const codes = r.byDay?.length ? DAYS.filter((d) => r.byDay!.includes(d)) : [DAYS[(start.getUTCDay() + 6) % 7]];
    const days = codes.map((c) => intl(lang, { weekday: 'short' }).format(new Date(MONDAY + DAYS.indexOf(c) * DAY_MS))).join(', ');
    const rule = r.freq === 'daily'
      ? tgText(lang, n > 1 ? 'cal_every_n_days' : 'cal_every_day', { n })
      : tgText(lang, n > 1 ? 'cal_every_n_weeks' : 'cal_every_week', { n, days });
    const end = r.until
      ? tgText(lang, 'cal_until', { date: day(wall(`${r.until.slice(0, 10)}T00:00:00`), { day: 'numeric', month: 'long' }) })
      : r.count ? tgText(lang, 'cal_times', { n: r.count }) : '';
    return `${rule}, ${time}${end ? ` — ${end}` : ''}`;
  }
  const inDays = Math.round((Date.parse(`${start.toISOString().slice(0, 10)}T00:00:00Z`) - Date.parse(`${nowLocal.slice(0, 10)}T00:00:00Z`)) / DAY_MS);
  const near = inDays === 0 || inDays === 1 ? new Intl.RelativeTimeFormat(tgLocale(lang), { numeric: 'auto' }).format(inDays, 'day') : '';
  if (inDays === 0) return `${near}, ${time}`;
  return [near, day(start, { weekday: 'long', day: 'numeric', month: 'long' }), time].filter(Boolean).join(', ');
}

/** Название и время: общая часть карточки и её итога. */
const what = (lang: string, p: Card, nowLocal: string) => [p.event.title, whenText(lang, p.event, nowLocal)].filter(Boolean).join('\n');

export function cardText(lang: string, p: Card, nowLocal: string): string {
  const names = (p.conflicts ?? []).slice(0, 3).map((c) => `${c.title} (${hhmm(wall(instantToLocal(new Date(c.at), p.timezone)))})`).join(', ');
  return [what(lang, p, nowLocal), p.event.note?.trim(), names && `\n${tgText(lang, 'cal_conflict', { names })}`].filter(Boolean).join('\n');
}

/** Чем кончилось нажатие. Сырую причину сбоя не показываем: она русская и техническая, полная — в журнале. */
export function resultText(lang: string, p: Card, r: ProposalResult, nowLocal: string): string {
  const w = what(lang, p, nowLocal);
  const title = p.event.title;
  if (r.outcome === 'failed') return `${w}\n\n${tgText(lang, 'cal_failed')}`;
  if (r.outcome === 'already_accepted') return tgText(lang, 'cal_already', { what: w });
  if (r.outcome !== 'accepted') return tgText(lang, 'cal_dismissed', { what: title });
  const lines: string[] = [];
  if (p.kind === 'task') lines.push(tgText(lang, r.reminder ? 'cal_done_remind' : 'cal_done_task', { what: w }));
  else if (r.storedIn === 'linkeon') {
    lines.push(tgText(lang, 'cal_done_own', { what: w }));
    if (r.reminder) lines.push(tgText(lang, 'cal_own_reminder', { n: EVENT_REMINDER_MIN }));
    lines.push(tgText(lang, 'cal_connect', { url: `${CABINET}${SECTION_PATHS.calendars}` }));
  } else lines.push(tgText(lang, 'cal_done_event', { what: w }));
  if (r.reminder === false) lines.push(tgText(lang, 'cal_no_reminder'));
  if (r.failed) lines.push(tgText(lang, 'cal_partial', { done: r.created ?? 0, total: (r.created ?? 0) + r.failed }));
  return lines.join('\n');
}

/** late — местное время, в которое должно было прийти: сервер лежал или Telegram не принимал. */
export function reminderText(lang: string, r: Pick<Reminder, 'title' | 'occurrence' | 'source'>, late?: string): string {
  const head = r.source === 'linkeon_event'
    ? `⏰ ${tgText(lang, 'rem_event', { time: hhmm(wall(r.occurrence)), title: r.title })}`
    : `⏰ ${r.title}`;
  return late ? `${head}\n${tgText(lang, 'rem_late', { time: late })}` : head;
}
