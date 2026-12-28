# Этап 2, часть 1: часовой пояс и одно подтверждение — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** время событий и дел — в поясе человека, а одно предложение нельзя добавить дважды ни в вебе, ни в лаунчере.

**Architecture:** чистый модуль `common/timezone.ts` считает «местное время ↔ момент» с учётом летнего времени; `TimezoneService` хранит пояс в `profile_data.timezone`. Функции календаря получают пояс параметром, по умолчанию — прежний Екатеринбург: у кого пояса нет, поведение не меняется. Подтверждение предложения — одна функция `acceptProposal`, её зовут лаунчер и веб.

**Tech Stack:** NestJS 10, TypeScript, PostgreSQL, Jest; фронт — React 18, Vitest.

Спека: `docs/superpowers/specs/2026-12-28-tg-bot-calendar-reminders-design.md`, разделы 1 и 2.

## Правила

- Бэк: рабочая копия `~/Downloads/spirits_back/.worktrees/tg-bot-calendar`, ветка `feat/tg-bot-calendar`. Фронт: `~/Downloads/spirits_front/.worktrees/tg-bot-calendar`, та же ветка.
- Тесты и сборка — только на ноде `dv@85.192.61.231`, в клонах `~/ci/`. Прогон отвязан от ssh, части идут параллельно.
- Каждая задача: красный тест → прогон → код → прогон → коммит. `git add` поимённо. В `main` не пушить, не выкатывать.

## Что решено при чтении кода

- Прежним пользователям календаря пояс записывается **один раз руками при выкате** (задача 9), а не миграцией при каждом старте: иначе она ставила бы Екатеринбург и новым людям.
- Кнопка «Добавить» без подключённого календаря остаётся закрытой до части 2: пока напоминаний нет, запись «в Linkeon» веб-пользователь нигде не увидит.
- `trip/calendar.ts: foldCalendarLines` не трогаем: его зовут только его собственные тесты.
- Ассистент не видит местного времени человека (`chat.service.ts` его не передаёт). Для «через 10 минут» это понадобится — часть 2.

## Файлы

| Файл | Что |
|---|---|
| `src/common/timezone.ts` (новый) | перевод времени, проверка пояса, `VTIMEZONE` |
| `src/common/services/timezone.service.ts` (новый) | пояс человека: прочитать, записать |
| `src/profile/profile-patch.ts` | поле `timezone` в белом списке |
| `src/calendar/recurrence.ts`, `linkeon-tasks.service.ts`, `caldav.ts`, `calendar.service.ts`, `src/talerid/talerid-calendar.connector.ts` | пояс параметром |
| `src/trip/trip.service.ts`, `src/trip/day-framing.ts` | «сегодня» и время — в поясе человека |
| `src/chat/chat-tools.ts` | аргумент `timezone`, ответ `need_timezone`, время в `read_calendar` |
| `src/calendar/proposal-accept.ts` (новый) | принять / отклонить предложение |
| `src/calendar/calendar.controller.ts` | `POST proposals/:id/accept`, `/dismiss` |
| `src/tg-bot/tg-bot.service.ts` | чистка запасной папки |
| фронт: `components/calendar/*`, `contexts/AuthContext.tsx`, `utils/browserTimezone.ts` (новый) | карточка по статусу, пояс браузера |

---

### Task 1: `common/timezone.ts`

**Files:** Create `src/common/timezone.ts`, `src/common/timezone.spec.ts`

- [ ] **Step 1: тест**

```ts
import { DEFAULT_TZ, instantToLocal, isValidTz, localDay, localToInstant, offsetIso, vtimezone, wallClock } from './timezone';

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
```

- [ ] **Step 2: прогон** `src/common/timezone` → FAIL «Cannot find module './timezone'».
- [ ] **Step 3: код**

```ts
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

/** Местные часы как Date: читать через getUTC*. */
export function wallClock(d: Date, tz: string = DEFAULT_TZ): Date {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d);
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
  const guess = asUtc - offsetMinutes(asUtc, tz) * 60_000;
  return new Date(asUtc - offsetMinutes(guess, tz) * 60_000);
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

/** Местное время со смещением пояса: «2026-07-20T15:00:00+03:00». */
export function offsetIso(naive: string, tz: string = DEFAULT_TZ): string {
  if (HAS_OFFSET.test(naive)) return naive;
  return `${naive}${fmtOffset(offsetMinutes(localToInstant(naive, tz).getTime(), tz), ':')}`;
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
```

- [ ] **Step 4: прогон** → PASS. **Step 5: коммит** `feat(common): местное время человека — перевод с учётом летнего времени`.

---

### Task 2: пояс в профиле

**Files:** Create `src/common/services/timezone.service.ts`, `.spec.ts`; Modify `src/common/common.module.ts` (provider + export рядом с `LanguageService`), `src/profile/profile-patch.ts:74`, `src/profile/profile-allowlist.spec.ts`

- [ ] **Step 1: тесты**

```ts
// profile-allowlist.spec.ts
it('timezone: IANA принимается, мусор отбрасывается', () => {
  expect(sanitizeProfilePatch({ timezone: 'Europe/Moscow' })).toEqual({ patch: { timezone: 'Europe/Moscow' }, dropped: [] });
  for (const bad of ['+03:00', 'Europe/Nowhere', '', null, 3]) {
    expect(sanitizeProfilePatch({ timezone: bad })).toEqual({ patch: {}, dropped: ['timezone'] });
  }
});

// timezone.service.spec.ts
const make = (row: any) => {
  const pg = { query: jest.fn(async () => { if (row instanceof Error) throw row; return { rows: row ? [row] : [], rowCount: 1 }; }) };
  return { pg, svc: new TimezoneService(pg as any) };
};
it('известный пояс — known; пустой, кривой и сбой базы — прежний пояс и known: false', async () => {
  expect(await make({ tz: 'Europe/Moscow' }).svc.forUser('u')).toEqual({ tz: 'Europe/Moscow', known: true });
  for (const row of [null, { tz: null }, { tz: 'мусор' }, new Error('db down')]) {
    expect(await make(row).svc.forUser('u')).toEqual({ tz: DEFAULT_TZ, known: false });
  }
});
it('set: пишет только настоящий пояс', async () => {
  const { svc, pg } = make(null);
  expect(await svc.set('u', 'Asia/Dubai')).toBe(true);
  expect(pg.query.mock.calls[0][1]).toEqual(['u', 'Asia/Dubai']);
  expect(await svc.set('u', 'Дубай')).toBe(false);
  expect(pg.query).toHaveBeenCalledTimes(1);
});
```

- [ ] **Step 2: прогон** → FAIL. **Step 3: код**

```ts
@Injectable()
export class TimezoneService {
  private readonly logger = new Logger(TimezoneService.name);
  constructor(private readonly pg: PgService) {}

  /** Пояс человека. known: false — не знаем: считаем по прежнему поясу продукта, инструмент спросит. */
  async forUser(userId: string): Promise<{ tz: string; known: boolean }> {
    try {
      const r = await this.pg.query(
        `SELECT profile_data->>'timezone' AS tz FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`, [userId]);
      const tz = r.rows[0]?.tz;
      if (isValidTz(tz)) return { tz, known: true };
    } catch (e: any) { this.logger.warn(`пояс не прочитан: ${e?.message}`); }
    return { tz: DEFAULT_TZ, known: false };
  }

  async set(userId: string, tz: string): Promise<boolean> {
    if (!isValidTz(tz)) return false;
    const r = await this.pg.query(
      `UPDATE ai_profiles_consolidated
          SET profile_data = jsonb_set(COALESCE(profile_data, '{}'::jsonb), '{timezone}', to_jsonb($2::text))
        WHERE user_id = $1`, [userId, tz]);
    return (r.rowCount ?? 0) > 0;
  }
}
```

`profile-patch.ts`, рядом с `language`:

```ts
if (key === 'timezone') {
  if (isValidTz(value)) patch.timezone = value;
  else dropped.push(key);
  continue;
}
```

- [ ] **Step 4: прогон** → PASS (плюс `src/profile/`). **Step 5: коммит** `feat(profile): часовой пояс человека`.

---

### Task 3: повторы, дела, CalDAV, Taler ID — пояс параметром

**Files:** Modify `src/calendar/recurrence.ts`, `src/calendar/linkeon-tasks.service.ts`, `src/calendar/caldav.ts`, `src/calendar/calendar.types.ts` (`CalendarCreds.tz?: string`), `src/talerid/talerid-calendar.connector.ts`; Test: их спеки

Сигнатуры: `LinkeonTasksService.list(userId, from, to, now?, tz = DEFAULT_TZ)`; `buildVEvent(e, uid, tz = DEFAULT_TZ)`, `buildVTodo(t, uid, done, tz = DEFAULT_TZ)`; `YandexCalDavConnector` берёт `creds.tz ?? DEFAULT_TZ`; `TalerIdCalendarConnector.createEvent(userId, event, tz = DEFAULT_TZ)`, `.listTasks(userId, start, end, now, tz = DEFAULT_TZ)`.

- [ ] **Step 1: тесты**

```ts
// recurrence.spec.ts — повтор не зависит от пояса: это календарные даты
it('until включает последний день; переход месяца и года — по календарю', () => {
  expect(expandOccurrences({ datetime: '2026-12-30T23:30:00', recurrence: { freq: 'daily', until: '2027-01-01' } }))
    .toEqual(['2026-12-30T23:30:00', '2026-12-31T23:30:00', '2027-01-01T23:30:00']);
});

// caldav.spec.ts
it('пояс человека: TZID и конец события — в нём', () => {
  const v = buildVEvent({ title: 'X', datetime: '2026-07-20T23:30:00', durationMin: 60 }, 'u', 'Europe/Moscow');
  expect(v).toContain('DTSTART;TZID=Europe/Moscow:20260720T233000');
  expect(v).toContain('DTEND;TZID=Europe/Moscow:20260721T003000');
});
it('без пояса — прежний Екатеринбург', () => {
  expect(buildVEvent({ title: 'X', datetime: '2026-07-20T15:00:00' }, 'u')).toContain('DTSTART;TZID=Asia/Yekaterinburg:20260720T150000');
});

// linkeon-tasks.spec.ts — рутина 09:00 по Москве: момент и «сегодня» московские
it('рутина разворачивается в поясе человека', async () => {
  const pg = { query: jest.fn()
    .mockResolvedValueOnce({ rows: [{ uid: 'r', title: 'Зарядка', due: '2026-07-01T06:00:00Z', recurrence: { freq: 'daily' }, status: 'pending' }] })
    .mockResolvedValueOnce({ rows: [] }) };
  const out = await new LinkeonTasksService(pg as any).list('u',
    new Date('2026-07-20T00:00:00Z'), new Date('2026-07-20T20:00:00Z'), new Date('2026-07-20T00:00:00Z'), 'Europe/Moscow');
  expect(out).toEqual([expect.objectContaining({ due: '2026-07-20T06:00:00.000Z', occurrenceDate: '2026-07-20' })]);
});

// talerid-calendar.connector.spec.ts
it('createEvent: смещение пояса человека', async () => {
  const c = connectorWithCallTool();   // помощник спека: перехватывает callTool
  await c.svc.createEvent('u', { title: 'X', datetime: '2026-07-20T15:00:00', durationMin: 30 } as any, 'Europe/Moscow');
  expect(c.calls[0].args).toMatchObject({ startAt: '2026-07-20T15:00:00+03:00', endAt: '2026-07-20T15:30:00+03:00' });
});
```

- [ ] **Step 2: прогон** → FAIL. **Step 3: код**
  - `recurrence.ts`: `OFFSET` убрать. `addDays` — `new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)`; предел — `if (until && curDateStr > until) break;`.
  - `linkeon-tasks.service.ts`: свои `localDay`/`naiveLocal`/`OFFSET` заменить на `localDay(d, tz)`, `instantToLocal(d, tz)`, `localToInstant(dt, tz)` из `common/timezone`.
  - `caldav.ts`: `TZID`/`OFFSET`/`VTIMEZONE_ASIA_YEKATERINBURG` убрать; конец — `instantToLocal(end, tz)`; `putVEvent` кладёт `vtimezone(tz, localToInstant(event.datetime, tz))`. `DUE` читать вместе с его `TZID` (`/^DUE(?:;TZID=([^:;\r\n]+))?[^:\r\n]*:(.*)$/m`): дела, записанные раньше, остаются в Екатеринбурге; `setTaskDone` пишет тот же `TZID` обратно.
  - `talerid-calendar.connector.ts`: `occurrenceToOffsetIso` → `offsetIso(occ, tz)`; конец — `offsetIso(instantToLocal(end, tz), tz)`; `localDay`/`localHms` — с `tz`.
- [ ] **Step 4: прогон** `src/calendar/`, `src/talerid/` → PASS, прежние ожидания не менять. **Step 5: коммит**.

---

### Task 4: `CalendarService` — пояс человека

**Files:** Modify `src/calendar/calendar.service.ts`; Test `calendar.service.spec.ts`, `quick-add-decide.spec.ts`, `routine-time.spec.ts`

Последний параметр конструктора — `@Optional() private readonly timezones?: TimezoneService` (в `CalendarModule` приходит из `CommonModule`). `private async tz(userId) { return (await this.timezones?.forUser(userId))?.tz ?? DEFAULT_TZ; }`.

- [ ] **Step 1: тесты**

```ts
it('createEvent: событие уходит в календарь в поясе человека', async () => {
  const { svc, connector } = connectedYandex({ timezone: 'Europe/Moscow' });
  await svc.createEvent('u', { title: 'X', datetime: '2026-07-20T15:00:00' });
  expect(connector.createEvent.mock.calls[0][0].tz).toBe('Europe/Moscow');
});
it('диапазон чтения и пересечения — в поясе человека', async () => {
  const { svc, listEvents } = withListEvents({ timezone: 'Europe/Moscow' });
  await svc.listEventsLocalRange('u', '2026-07-20', '2026-07-20');
  expect(listEvents.mock.calls[0].slice(1).map((d: Date) => d.toISOString()))
    .toEqual(['2026-07-19T21:00:00.000Z', '2026-07-20T21:00:00.000Z']);
});
it('дело из предложения хранит момент в поясе человека', async () => {
  const { svc, tasks } = noCalendar({ timezone: 'Europe/Moscow' });
  await svc.createTaskFromProposal('u', { title: 'X', datetime: '2026-07-20T09:00:00' });
  expect(tasks.create.mock.calls[0][1].due).toBe('2026-07-20T09:00:00+03:00');
});
it('routineDue: якорь рутины — со смещением пояса', () => {
  expect(CalendarService.routineDue('2026-07-20', '08:00', new Date('2026-07-20T05:00:00Z'), 'Europe/Moscow')).toBe('2026-07-20T08:00:00+03:00');
});
```

- [ ] **Step 2: прогон** → FAIL. **Step 3: код.** `withOffset(s, tz)` → `offsetIso`; `parseLocalStart/End(s, tz)` — конец дня считать как начало следующего календарного дня (в сутках перевода не 24 часа); `overlaps(p, existing, durationMin, tz)`; `findConflicts`, `listEventsLocalRange`, `listPendingProposals`, `creds` (кладёт `tz`), `createTaskFromProposal`, `quickAddFromText` (вместо `+5 * 3600_000` — `wallClock(now, tz)`, в подсказке модели — имя пояса), `decideQuickAdd(parsed, tz)`, `routineDue(…, tz)`, `humanWhen/humanDay/eventWhenText(…, tz)`. `OFFSET` в файле не остаётся.
- [ ] **Step 4: прогон** `src/calendar/`, `src/voice-call/` → PASS. **Step 5: коммит**.

---

### Task 5: лаунчер и ассистент

**Files:** Modify `src/trip/trip.service.ts` (`computeCopilotState({ …, tz? })`, `getState`, `hhmm`, `day` для `dayFramingStore`), `src/trip/day-framing.ts` (`buildMorningFacts/buildEveningFacts({ …, tz? })`), `src/chat/chat-tools.ts`; Test: их спеки, `chat-tools.timezone.spec.ts` (новый)

- [ ] **Step 1: тесты**

```ts
// trip.today.spec.ts
it('«сегодня» — в поясе человека', () => {
  const s = computeCopilotState({ tasks: [], now: new Date('2026-07-20T20:30:00Z'), tz: 'Europe/Moscow',
    events: [{ at: '2026-07-21T20:30:00Z', title: 'Поздняя', source: 'x' }] });
  // В Москве ещё 20-е, горизонт — до конца 21-го (21:00Z): событие в 23:30 21-го видно.
  expect(s.events?.map((e) => e.title)).toEqual(['Поздняя']);
});

// chat-tools.timezone.spec.ts
it('пояс неизвестен, а время названо — спросить, предложение не создавать', async () => {
  const { svc, calendar } = tools({ known: false });
  const r: any = await svc.executeTool('u', 'propose_calendar_event', { title: 'X', datetime: '2026-07-20T15:00:00' });
  expect(r).toMatchObject({ ok: false, need_timezone: true });
  expect(calendar.saveProposal).not.toHaveBeenCalled();
});
it('модель прислала пояс — запомнили и создали', async () => {
  const { svc, calendar, timezones } = tools({ known: false });
  await svc.executeTool('u', 'propose_calendar_event', { title: 'X', datetime: '2026-07-20T15:00:00', timezone: 'Europe/Moscow' });
  expect(timezones.set).toHaveBeenCalledWith('u', 'Europe/Moscow');
  expect(calendar.saveProposal).toHaveBeenCalled();
});
it('дело без времени пояса не требует', async () => {
  const { svc, calendar } = tools({ known: false });
  await svc.executeTool('u', 'propose_calendar_event', { title: 'Купить хлеб', kind: 'task' });
  expect(calendar.saveProposal).toHaveBeenCalled();
});
it('read_calendar отдаёт время в поясе человека', async () => {
  const { svc } = tools({ known: true, tz: 'Europe/Moscow', events: [{ at: '2026-07-20T12:00:00Z', title: 'X', source: 'y' }] });
  const r: any = await svc.executeTool('u', 'read_calendar', { from: '2026-07-20', to: '2026-07-20' });
  expect(r.events[0].start).toBe('2026-07-20T15:00:00+03:00');
});
```

- [ ] **Step 2: прогон** → FAIL. **Step 3: код.** В схемы `propose_calendar_event` и `manage_routine` — `timezone: { type: 'string', description: 'Пояс человека (IANA, напр. "Europe/Moscow"). Передавай, только если он назвал город или вернулся need_timezone.' }`. Общий помощник:

```ts
/** null — пояс есть (или не нужен); иначе ответ модели: спросить город. */
private async needTimezone(userId: string, arg: unknown, timed: boolean): Promise<ToolResult | null> {
  if (!this.timezones) return null;
  if (typeof arg === 'string' && arg.trim() && (await this.timezones.set(userId, arg.trim()))) return null;
  if (!timed || (await this.timezones.forUser(userId)).known) return null;
  return {
    ok: false, need_timezone: true,
    error: 'Часовой пояс человека неизвестен. Спроси, в каком он городе, и повтори вызов с timezone (IANA).',
  };
}
```

  `manage_routine`: `tz = existing?.tz || пояс человека`; прежнего `|| 'Europe/Moscow'` нет. `toLocalIso(iso, tz)` = `offsetIso(instantToLocal(new Date(iso), tz), tz)`.
- [ ] **Step 4: прогон** `src/trip/`, `src/chat/chat-tools`, `src/mcp/` → PASS. **Step 5: коммит**.

---

### Task 6: одно подтверждение предложения

**Files:** Create `src/calendar/proposal-accept.ts`, `proposal-accept.spec.ts`, `proposal-accept.pg.spec.ts`; Modify `calendar.service.ts` (`setProposalStatus` с правками, `getProposal` + `status`, `timezone`; `saveProposal` одним запросом), `calendar.controller.ts`, `src/trip/trip.service.ts:487-511`

- [ ] **Step 1: тесты**

```ts
const cal = (o: any = {}) => ({
  setProposalStatus: jest.fn(async () => o.flipped ?? true),
  getProposal: jest.fn(async () => ('proposal' in o ? o.proposal : { kind: 'event', event: { title: 'X', datetime: '2026-07-20T15:00:00' }, status: 'pending' })),
  revertProposalToPending: jest.fn(async () => {}),
  createEvent: jest.fn(async () => o.created ?? { ok: true, created: 1, failed: 0 }),
  createTaskFromProposal: jest.fn(async () => true),
});
it('первый — записывает, второй — узнаёт итог и ничего не создаёт', async () => {
  expect(await acceptProposal(cal() as any, 'u', 'p')).toMatchObject({ outcome: 'accepted', created: 1 });
  const second = cal({ flipped: false, proposal: { kind: 'event', event: {}, status: 'accepted' } });
  expect(await acceptProposal(second as any, 'u', 'p')).toEqual({ outcome: 'already_accepted' });
  expect(second.createEvent).not.toHaveBeenCalled();
});
it('запись не удалась — предложение снова ждёт, причина — наружу', async () => {
  const c = cal({ created: { ok: false, error: 'Календарь не подключён' } });
  expect(await acceptProposal(c as any, 'u', 'p')).toEqual({ outcome: 'failed', error: 'Календарь не подключён' });
  expect(c.revertProposalToPending).toHaveBeenCalledWith('u', 'p');
});
it('бросок при записи — тоже возврат в ожидание', async () => {
  const c = cal(); c.createEvent.mockRejectedValue(new Error('сеть'));
  expect((await acceptProposal(c as any, 'u', 'p')).outcome).toBe('failed');
  expect(c.revertProposalToPending).toHaveBeenCalled();
});
it('правки карточки: время, длительность, тип; мусор отброшен', async () => {
  const c = cal();
  await acceptProposal(c as any, 'u', 'p', { datetime: '2026-07-21T10:00:00', durationMin: 30, kind: 'task', title: 'подмена' } as any);
  expect(c.setProposalStatus).toHaveBeenCalledWith('u', 'p', 'accepted', { datetime: '2026-07-21T10:00:00', durationMin: 30 }, 'task');
  const d = cal();
  await acceptProposal(d as any, 'u', 'p', { datetime: 'завтра', durationMin: -5, kind: 'x' } as any);
  expect(d.setProposalStatus).toHaveBeenCalledWith('u', 'p', 'accepted', {}, undefined);
});
it('чужое или несуществующее — not_found', async () => {
  expect(await acceptProposal(cal({ flipped: false, proposal: null }) as any, 'u', 'p')).toEqual({ outcome: 'not_found' });
});
```

`proposal-accept.pg.spec.ts` (живая база, TEMP-таблица): два `setProposalStatus` из двух соединений разом — `true` ровно у одного; правки легли в `event`; две одновременные `saveProposal` одного события дают один `id`.

- [ ] **Step 2: прогон** → FAIL. **Step 3: код**

```ts
export type ProposalOutcome = 'accepted' | 'dismissed' | 'already_accepted' | 'already_dismissed' | 'not_found' | 'failed';
export interface ProposalEdits { datetime?: string; durationMin?: number; kind?: 'event' | 'task' }
type Calendar = Pick<CalendarService, 'setProposalStatus' | 'getProposal' | 'revertProposalToPending' | 'createEvent' | 'createTaskFromProposal'>;

const LOCAL_DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/**
 * Принять предложение ассистента — один путь для веба, лаунчера и (часть 2)
 * Telegram. Сначала атомарно pending → accepted, запись — только у того, кто
 * перевёл: второе нажатие и второе устройство дубля не создают.
 */
export async function acceptProposal(
  calendar: Calendar, userId: string, id: string, edits: ProposalEdits = {},
): Promise<{ outcome: ProposalOutcome; created?: number; failed?: number; error?: string }> {
  const patch: { datetime?: string; durationMin?: number } = {};
  if (typeof edits.datetime === 'string' && LOCAL_DT.test(edits.datetime)) {
    patch.datetime = edits.datetime.length === 16 ? `${edits.datetime}:00` : edits.datetime;
  }
  if (Number.isInteger(edits.durationMin) && edits.durationMin! >= 5 && edits.durationMin! <= 1440) patch.durationMin = edits.durationMin;
  const kind = edits.kind === 'event' || edits.kind === 'task' ? edits.kind : undefined;
  if (!(await calendar.setProposalStatus(userId, id, 'accepted', patch, kind))) return closed(calendar, userId, id);

  let error = 'Не удалось записать';
  try {
    const p = await calendar.getProposal(userId, id);
    if (p?.kind === 'task') {
      if (await calendar.createTaskFromProposal(userId, p.event as any)) {
        return { outcome: 'accepted', created: p.event.dates?.length || 1, failed: 0 };
      }
    } else if (p) {
      const r = await calendar.createEvent(userId, p.event);
      if (r.ok) return { outcome: 'accepted', created: r.created ?? 1, failed: r.failed ?? 0 };
      error = r.error || error;
    }
  } catch { /* сервисы календаря пишут причину в лог сами */ }
  await calendar.revertProposalToPending(userId, id);
  return { outcome: 'failed', error };
}

export async function dismissProposal(calendar: Calendar, userId: string, id: string): Promise<{ outcome: ProposalOutcome }> {
  return (await calendar.setProposalStatus(userId, id, 'dismissed')) ? { outcome: 'dismissed' } : closed(calendar, userId, id);
}

async function closed(calendar: Calendar, userId: string, id: string): Promise<{ outcome: ProposalOutcome }> {
  const status = (await calendar.getProposal(userId, id))?.status;
  if (status === 'accepted') return { outcome: 'already_accepted' };
  return { outcome: status === 'dismissed' ? 'already_dismissed' : 'not_found' };
}
```

`setProposalStatus(userId, id, status, patch = {}, kind?)`:

```sql
UPDATE calendar_proposals SET status = $3, event = event || $4::jsonb, kind = COALESCE($5, kind)
 WHERE id = $1 AND user_id = $2 AND status = 'pending'
```

`saveProposal` — под `pg_advisory_xact_lock(hashtext($1))` одним запросом: `WITH dupe AS (SELECT id … 10 секунд), ins AS (INSERT … SELECT … WHERE NOT EXISTS (SELECT 1 FROM dupe) RETURNING id) SELECT id FROM dupe UNION ALL SELECT id FROM ins LIMIT 1`. Замок берётся отдельным оператором той же транзакции: снимок `WITH` иначе старше замка.

Контроллер:

```ts
@Post('proposals/:id/accept')
@UseGuards(JwtGuard)
async acceptProposal(@CurrentUser() user: any, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: ProposalEdits) {
  return acceptProposal(this.calendar, String(user.userId), id, body ?? {});
}
@Post('proposals/:id/dismiss')
@UseGuards(JwtGuard)
async dismissProposal(@CurrentUser() user: any, @Param('id', new ParseUUIDPipe()) id: string) {
  return dismissProposal(this.calendar, String(user.userId), id);
}
```

`TripService.applyAction`: ветки `proposal_accept` / `proposal_dismiss` зовут эти функции.

- [ ] **Step 4: прогон** `src/calendar/`, `src/trip/` → PASS. **Step 5: коммит**.

---

### Task 7: фронт — карточка по статусу и пояс браузера

**Files:** Modify `src/components/calendar/InlineCalendarProposals.tsx`, `CalendarProposalCard.tsx`, `src/contexts/AuthContext.tsx:235`; Create `src/utils/browserTimezone.ts`; Test `CalendarProposalCard.test.tsx`, `browserTimezone.test.ts` (новые)

- [ ] **Step 1: тесты**
  - «Добавить» шлёт `/webhook/calendar/proposals/<id>/accept` с `{ datetime, durationMin, kind }`, а не `/calendar/events`.
  - Предложение со `status: 'accepted'` рисуется «Добавлено» без кнопок; `dismissed` — не рисуется.
  - Ответ `already_accepted` — «Добавлено», не ошибка; `failed` — текст `error` и «Повторить».
  - «Отклонить» шлёт `/dismiss`; сбой сети карточку всё равно скрывает.
  - Серия шлёт `accept` с `{ kind }` и показывает `created/failed`.
  - `syncBrowserTimezone`: пояс в профиле есть — ничего не шлёт; пуст — один `profile-update` с `{ timezone }`; браузер пояса не знает — ничего.
- [ ] **Step 2: прогон на ноде** → FAIL. **Step 3: код.** Карточка получает `id`, `status`, `timezone` (время пересечений — в нём). `browserTimezone.ts`:

```ts
/** Пояс браузера в профиль — только если там пусто: поездка не должна сдвигать напоминания. */
export function syncBrowserTimezone(profileTz: unknown, post: (url: string, body: unknown) => Promise<unknown>): void {
  if (profileTz) return;
  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return; }
  if (!tz) return;
  post('/webhook/profile-update', { timezone: tz }).catch((e) => console.warn('Не удалось сохранить пояс в профиль:', e));
}
```

- [ ] **Step 4: прогон** `src/components/calendar`, `src/components/chat`, `src/utils`, `pnpm build` → PASS. **Step 5: коммит**.

---

### Task 8: запасная папка файлов бота

**Files:** Modify `src/tg-bot/tg-bot.service.ts` (`pruneWorkspaces`); Test `tg-bot.workspace.spec.ts`

- [ ] Тест: папка старше срока в запасном корне убирается так же, как в основном; свежая — остаётся. Запасной корень в тесте — через `TG_WORKSPACE_FALLBACK_ROOT`, чтобы не трогать настоящую `/tmp`.
- [ ] Код: цикл `for (const root of workspaceRoots())`; запасной корень — `process.env.TG_WORKSPACE_FALLBACK_ROOT || path.join(os.tmpdir(), 'linkeon-tg-workspace')`.
- [ ] Прогон `src/tg-bot/` → PASS, коммит.

---

### Task 9: проверка и выкат (с OK владельца)

- [ ] Полные прогоны бэка и фронта против `main` дельтой, `tsc`, сборки, графы модулей (`src/shorts/shorts\.module`, `src/blog/blog\.module`).
- [ ] Независимое ревью обеих веток.
- [ ] Справка: `src/platform-kb/articles/calendars.ts` — время событий в поясе человека, где его сменить (сказать ассистенту).
- [ ] **До выката на проде** — кто уже пользуется календарём и делами, а пояса нет: сначала `SELECT`, показать список владельцу, затем `UPDATE … '{timezone}' = 'Asia/Yekaterinburg'` только для них.
- [ ] Выкат `deploy.sh`, затем руками: событие «завтра в 15:00» в подключённом календаре стоит на верном часе; двойное нажатие — одно событие; после перезагрузки страницы карточка «Добавлено».
