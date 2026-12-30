import { Injectable, Logger, OnModuleInit, BadRequestException, ForbiddenException, Optional } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';
import { CoPilotState } from './trip.types';
import { CalendarService, actionFor, troubleOf } from '../calendar/calendar.service';
import { LinkeonTasksService } from '../calendar/linkeon-tasks.service';
import { CalEvent, FailedSource, Task } from '../calendar/calendar.types';
import { TalerIdCalendarConnector } from '../talerid/talerid-calendar.connector';
import { DayFramingStore } from '../calendar/day-framing.store';
import { ChatService, RelaySessionBusyError } from '../chat/chat.service';
import { RelayDrainingError } from '../chat/relay-drain-retry';
import { activeWindow, buildMorningFacts, buildEveningFacts, framingPrompt, factsHash } from './day-framing';
import { TimezoneService } from '../common/services/timezone.service';
import { DEFAULT_TZ, instantToLocal, localDay, localToInstant } from '../common/timezone';
import { acceptProposal, dismissProposal } from '../calendar/proposal-accept';

// Ассистент, чьим "голосом" фреймится день [Ф3, 2026-08-05] — тот же RAYA_ID='14', которым
// routine-push.service.ts доставляет проактивные пуши (см. deliver() там же). Единый персонаж,
// не отдельный клиент/промпт-канал.
const FRAMING_ASSISTANT_ID = '14';

export const TRIP_STATE_VERSION = 1;

export interface TripAction {
  kind: string;
  payload: any;
}

/**
 * Pure function: the universal co-pilot state over the user's real tasks +
 * calendar events. Replaces the old trip-specific computeState (which read a
 * hardcoded TripPlan: legs/fuel/roadMarks/deadline/window). No I/O, no LLM —
 * deterministic given (tasks, events, now), so both the launcher and tests
 * can reproduce it exactly.
 *
 * - headline: nearest incomplete task by due date; falls back to the nearest
 *   event, then a calm default.
 * - contextLines: one line per event (📅), flagged ⚠️/warn on a REAL time
 *   overlap with another event (not the old "3h before departure" heuristic).
 * - reminders: ALL tasks (done and pending) so the launcher can render
 *   checkboxes; reminders[i].id is the task uid (carries into task_done).
 * - timeTriggers: pending tasks that have a due date.
 */
/**
 * Слить события из нескольких источников (ICS-календари + TalerID) в один список [6ad042df],
 * убрав дубли: один и тот же митинг может прийти и из Yandex/Outlook-ICS, и из TalerID-календаря.
 * Ключ дедупа = нормализованный заголовок + время начала с точностью до минуты. Порядок входа
 * сохраняется (первый источник выигрывает). Чистая функция — юнит-тестируется без сети.
 */
export function mergeEvents(...sources: CalEvent[][]): CalEvent[] {
  const seen = new Set<string>();
  const out: CalEvent[] = [];
  for (const list of sources) {
    for (const e of list) {
      const minute = e.at ? new Date(e.at).toISOString().slice(0, 16) : '';
      const key = `${(e.title || '').trim().toLowerCase()}|${minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
  }
  return out;
}

export function computeCopilotState(input: {
  tasks: Task[];
  events: CalEvent[];
  now: Date;
  horizonHours?: number;
  /** Пояс человека: в нём «сегодня», «завтра» и время строк. */
  tz?: string;
}): CoPilotState {
  const { events, now } = input;
  const tz = input.tz ?? DEFAULT_TZ;
  // Финальный дедуп-барьер задач (defense-in-depth, как mergeEvents для событий): один и тот же
  // uid может прийти из нескольких источников/слияний (list_schedule↔list_tasks, linkeon↔talerid,
  // vtodo) — без барьера дубль долетает до виджета (bug «паспорт» 2026-09-20). Ключ включает
  // occurrenceDate, чтобы поштучные вхождения рутины (один uid, разные дни) НЕ схлопнулись.
  const seenTaskKeys = new Set<string>();
  const tasks = input.tasks.filter((t) => {
    const key = `${t.uid}|${t.occurrenceDate ?? ''}`;
    if (seenTaskKeys.has(key)) return false;
    seenTaskKeys.add(key);
    return true;
  });
  // Горизонт «твой сегодня» = СЕГОДНЯ + ЗАВТРА целиком (календарные дни человека),
  // послезавтра НЕ показываем. Явный horizonHours (тесты/спец-режимы) → старое скользящее now+Nч.
  // Конец завтра — по календарю, а не +48 часов: в сутках перевода часов их 23 или 25.
  const [y, m, d] = localDay(now, tz).split('-').map(Number);
  const dayAfterTomorrow = new Date(Date.UTC(y, m - 1, d + 2)).toISOString().slice(0, 10);
  const horizonEnd = input.horizonHours != null
    ? now.getTime() + input.horizonHours * 3_600_000
    : localToInstant(`${dayAfterTomorrow}T00:00:00`, tz).getTime();
  const horizonHours = input.horizonHours ?? 48;
  const parse = (s: string) => localToInstant(s, tz).getTime();

  // --- «Твой сегодня» [2026-08-01] ---
  // События: в ГОРИЗОНТЕ (показываем по времени) vs ЗА горизонтом (→ «Дальше», не засоряем сегодня).
  const sortedEvents = [...events].sort((a, b) => parse(a.at) - parse(b.at));
  // Событие релевантно, пока НЕ закончилось: прошедшие (уже отгремевшие) уходят, иначе «ближайшим»
  // становится утренняя рутина, отшумевшая с утра, вместо реальной вечерней записи сегодня.
  const notEnded = (e: CalEvent) => (e.end ? parse(e.end) : parse(e.at) + 3_600_000) >= now.getTime();
  const upcoming = sortedEvents.filter(notEnded);
  const horizonEvents = upcoming.filter((e) => parse(e.at) <= horizonEnd);
  const beyond = upcoming.filter((e) => parse(e.at) > horizonEnd);
  const nextBeyond = beyond[0];

  const isDone = (t: Task) => t.done || t.status === 'done';
  const isDropped = (t: Task) => t.status === 'dropped';
  const today = localDay(now, tz);
  const doneToday = (t: Task) => {
    if (!isDone(t)) return false;
    // «Сделано» показываем только за СЕГОДНЯШНИЙ ПО РАСПИСАНИЮ день: рутина — вхождение сегодня,
    // разовое — due сегодня; без срока — по факту выполнения (doneAt). Иначе вчерашние дела,
    // закрытые сегодня «в догонку», засоряют «сегодня» стопкой галочек.
    const ref = (t.occurrenceDate ? `${t.occurrenceDate}T00:00:00` : undefined) || t.due || t.doneAt;
    return ref ? localDay(new Date(parse(ref)), tz) === today : false;
  };
  // Все не-закрытые (для reminders/timeTriggers — обратная совместимость).
  const pending = tasks
    .filter((t) => !isDone(t) && !isDropped(t))
    .sort((a, b) => (a.due ? parse(a.due) : Infinity) - (b.due ? parse(b.due) : Infinity));
  // Зона «Дела и рутины»: не снятые; ПЕНДИНГ в горизонте (сегодня + просроченные; due=null=«когда-нибудь»)
  // + СДЕЛАННЫЕ СЕГОДНЯ (приглушённо — видно что уже закрыто). Дальше горизонта и сделанные не сегодня — нет.
  const zoneTasks = tasks
    .filter((t) => !isDropped(t))
    .filter((t) => (isDone(t) ? doneToday(t) : !t.due || parse(t.due) <= horizonEnd))
    .sort((a, b) => (a.due ? parse(a.due) : Infinity) - (b.due ? parse(b.due) : Infinity));

  const firstPending = zoneTasks.find((t) => !isDone(t));
  const headline = firstPending
    ? `Ближайшее: ${firstPending.title}`
    : horizonEvents[0]
      ? `Ближайшее событие: ${horizonEvents[0].title}`
      : 'Пока всё спокойно';

  const contextLines: CoPilotState['contextLines'] = [];
  const overlaps = (a: { at: string; end?: string }, b: { at: string; end?: string }) => {
    const as = parse(a.at);
    const ae = a.end ? parse(a.end) : as + 3_600_000;
    const bs = parse(b.at);
    const be = b.end ? parse(b.end) : bs + 3_600_000;
    return as < be && bs < ae;
  };
  const fmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: tz,
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const eventsOut: NonNullable<CoPilotState['events']> = [];
  horizonEvents.forEach((e, i) => {
    const conflict = horizonEvents.some((o, j) => j !== i && overlaps(e, o));
    contextLines.push({
      icon: conflict ? '⚠️' : '📅',
      text: `${fmt.format(new Date(e.at)).replace(/,/g, '')} — ${e.title}${conflict ? ' (пересечение)' : ''}`,
      tone: conflict ? 'warn' : undefined,
    });
    eventsOut.push({
      at: e.at, end: e.end, title: e.title, conflict, uid: e.uid, source: e.source,
      // деталь для просмотра в лаунчере [2026-09-30]
      description: e.description, location: e.location, meetingUrl: e.meetingUrl,
    });
  });

  const tasksOut: NonNullable<CoPilotState['tasks']> = zoneTasks.map((t) => ({
    uid: t.uid,
    title: t.title,
    status: isDone(t) ? 'done' : 'pending',
    due: t.due,
    deadline: t.deadline,
    isRoutine: Boolean(t.recurrence || t.isRoutine),
    occurrenceDate: t.occurrenceDate,
    overdue: Boolean(!isDone(t) && t.due && parse(t.due) < now.getTime()),
    doneAt: t.doneAt,
    source: t.source,
    // деталь для просмотра в лаунчере [2026-09-30]
    note: t.note, meetingUrl: t.meetingUrl,
  }));

  const reminders = tasks.map((t) => ({ id: t.uid, text: t.title, when: t.due ?? '', critical: false, done: isDone(t) }));
  // Напоминания «пора» [модель 2026-08-01]: СОБЫТИЕ пушит за лид-тайм (время критично, ждут другие);
  // обычные дела по времени НЕ пушат (важно не время, а факт — висят в виджете). Исключение — жёсткий
  // ДЕДЛАЙН дела. Анти-нудж: только критичное.
  const LEAD_MIN = 10;
  const eventTriggers = horizonEvents.map((e) => ({
    // У вхождений серии uid общий: без времени напоминание пришло бы только о первом.
    id: `event-${e.uid ? `${e.uid}-` : ''}${e.at}`,
    at: new Date(parse(e.at) - LEAD_MIN * 60_000).toISOString(),
    title: 'Скоро событие',
    body: e.title,
  }));
  const deadlineTriggers = pending
    .filter((t) => t.deadline)
    .map((t) => ({ id: `deadline-${t.uid}`, at: t.deadline!, title: 'Дедлайн', body: t.title }));
  const timeTriggers = [...eventTriggers, ...deadlineTriggers];

  return {
    headline,
    sub: undefined,
    contextLines,
    events: eventsOut,
    tasks: tasksOut,
    next: nextBeyond ? { at: nextBeyond.at, title: nextBeyond.title } : undefined,
    horizonHours,
    reminders,
    geoTriggers: [],
    timeTriggers,
    version: TRIP_STATE_VERSION,
    serverTime: now.toISOString(),
  };
}

@Injectable()
export class TripService implements OnModuleInit {
  private readonly logger = new Logger(TripService.name);

  /** Время данных в поясе человека — ему, а не в UTC. */
  private hhmm(at: Date, tz: string): string {
    return instantToLocal(at, tz).slice(11, 16);
  }

  constructor(
    private readonly pg: PgService,
    private readonly calendar: CalendarService,
    private readonly taleridCalendar: TalerIdCalendarConnector,
    private readonly linkeonTasks: LinkeonTasksService,
    // Ф3 day framing [2026-08-05] — опциональны в сигнатуре ТОЛЬКО чтобы не трогать
    // существующие позиционные `new TripService(pg, calendar, taleridCal, linkeonTasks)`
    // в старых тестах; в реальном DI-графе (TripModule импортирует ChatModule+CalendarModule)
    // оба провайдера всегда приходят.
    private readonly chat?: ChatService,
    private readonly dayFramingStore?: DayFramingStore,
    @Optional() private readonly timezones?: TimezoneService,
  ) {}

  private async tz(userId: string): Promise<string> {
    return (await this.timezones?.forUser(userId))?.tz ?? DEFAULT_TZ;
  }

  async onModuleInit() {
    try {
      // Read-only ICS calendar sources per user (personal + work). URLs carry private tokens, so
      // they're stored in the DB (not committed) — seeded out-of-band via SQL, not in code. Still
      // consumed directly by CalendarService.listEvents (T6), so the table must keep existing.
      await this.pg.query(
        `CREATE TABLE IF NOT EXISTS trip_calendars (
           user_id TEXT NOT NULL,
           kind    TEXT NOT NULL,
           url     TEXT NOT NULL,
           enabled BOOLEAN NOT NULL DEFAULT true,
           PRIMARY KEY (user_id, kind)
         )`,
      );
    } catch (e: any) {
      this.logger.error(`trip_calendars table init failed: ${e.message}`);
    }
  }

  /**
   * Universal co-pilot state: real tasks + events for this user, next 7 days.
   * No more hardcoded TripPlan/seed — the window is just "now .. now+7d".
   */
  async getState(userId: string): Promise<CoPilotState> {
    const now = new Date();
    const tz = await this.tz(userId);
    const start = now;
    const end = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    // ⚠️ allSettled, а НЕ all: источник, который не ответил, обязан быть НАЗВАН, а не
    // превратиться в пустоту. Владелец 11.10.2026: «в десктопе есть, телефон не видит» —
    // это TalerID отвечал 429, коннектор возвращал [], и человек видел пустой день вместо
    // ошибки. Пустой календарь и недоступный календарь выглядели одинаково.
    const settled = await Promise.allSettled([
      this.calendar.listTasks(userId, start, end),
      // Дела/рутины Линкеона [«дом дел», 2026-08-01] — облачная правда, наш стор.
      this.linkeonTasks.list(userId, start, end, now, tz),
      this.calendar.listEvents(userId, start, end),
      // TalerID-календарь — ещё один источник событий [6ad042df].
      this.taleridCalendar.listEvents(userId, start, end),
      // Дела/рутины TalerID [Фаза 2 спеки live 2026-08-02].
      this.taleridCalendar.listTasks(userId, start, end, now, tz),
    ]);
    const SOURCE_NAMES = ['Календарь', 'Дела Линкеона', 'Календарь', 'TalerID', 'TalerID'];
    // Стабильные id для экрана починки. Календарь свои подысточники называет сам.
    const SOURCE_KINDS = ['calendar', 'linkeon', 'calendar', 'talerid', 'talerid'];
    const degraded: string[] = [];
    const degradedDetails: FailedSource[] = [];
    const pick = <T>(i: number): T[] => {
      const r = settled[i];
      if (r.status === 'fulfilled') return r.value as T[];
      const name = SOURCE_NAMES[i];
      // ⚠️ Источник лёг — но если он сохранил последний удачный ответ, показываем ЕГО,
      // а не пустоту. 429 от TalerID держался у владельца часами, и всё это время день
      // выглядел пустым, хотя утром события приходили.
      //
      // Источник при этом ОСТАЁТСЯ названным недоступным, и в названии стоит время
      // данных: «TalerID (данные от 14:32)». Иначе старое выглядело бы свежим — это та
      // же подмена, что была с пустотой, только незаметнее.
      const reason = r.reason as any;
      // ⚠️ Календарь называет свои подысточники ПОИМЁННО («Рабочий Outlook», «Личный
      // календарь»): одно слово «Календарь» человеку ничего не говорит — он не знает,
      // что идти чинить. Остальные источники по-прежнему одним именем из SOURCE_NAMES.
      // ⚠️ Подробности берём у самого источника, если он их принёс (календарь приносит —
      // он один знает, какой из его пяти подысточников лёг и почему). Иначе описываем его
      // сами, тем немногим, что видно снаружи. Действие считается ОДНОЙ таблицей
      // `actionFor` и здесь, и в календаре: два места однажды разошлись бы, и человек
      // получил бы задание там, где делать нечего.
      const kind = SOURCE_KINDS[i];
      const own: FailedSource[] = Array.isArray(reason?.details) && reason.details.length
        ? (reason.details as FailedSource[])
        : [{ kind, name, trouble: troubleOf(reason), action: actionFor(kind, troubleOf(reason)) }];
      const kept = reason?.lastGood as { at: Date; items: any[] } | undefined;
      for (const d of own) {
        const label = kept ? `${d.name} (данные от ${this.hhmm(kept.at, tz)})` : d.name;
        if (!degraded.includes(label)) degraded.push(label);
        if (!degradedDetails.some((x) => x.kind === d.kind && x.name === d.name)) degradedDetails.push(d);
      }
      const names = own.map((d) => d.name);
      this.logger.warn(`[trip] источник «${names.join(', ')}» недоступен: ${reason?.message}`
        + (kept ? ` — показываем ответ от ${kept.at.toISOString()}` : ''));
      // `partial` — СВЕЖИЕ события соседних подысточников, а не устаревший ответ упавшего,
      // поэтому идут без пометки времени: помечать их «данные от …» значило бы соврать.
      if (Array.isArray(reason?.partial)) return reason.partial as T[];
      return (kept?.items as T[]) ?? [];
    };
    const vtodoTasks = pick<any>(0);
    const linkeonTasks = pick<any>(1);
    const icsEvents = pick<any>(2);
    const taleridEvents = pick<any>(3);
    const taleridTasks = pick<any>(4);
    // Дела: линкеоновские (наш стор) + внешние VTODO (Яндекс) + TalerID — источник несёт t.source.
    const tasks = [...linkeonTasks, ...vtodoTasks, ...taleridTasks];
    const events = mergeEvents(icsEvents, taleridEvents);
    const state = computeCopilotState({ tasks, events, now: new Date(), tz });
    // Pending-предложения агента [a5131311] — докладываем в стейт (чистая computeCopilotState их не
    // знает, это async из БД). Absent-safe: пустой список → лаунчер ничего не показывает.
    // Названный источник доезжает до экрана: лаунчер показывает «часть данных не получена».
    if (degraded.length) state.degraded = degraded;
    if (degradedDetails.length) state.degradedDetails = degradedDetails;
    const pending = await this.calendar.listPendingProposals(userId);
    // Контентный дедуп [фикс дублей 2026-07-29]: не предлагаем добавить то, что УЖЕ есть в календаре.
    // Кроет кросс-поверхностный вектор: событие создали в чате (POST /calendar/events, статус
    // предложения не тронут) → без этого фильтра виджет показал бы предложение снова → второй add.
    // Матч по нормализованному title + datetime в пределах ±10 мин (или тот же день, если без времени).
    const norm = (s: string) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const eventInCalendar = (ev: { title?: string; datetime?: string }): boolean => {
      const t = norm(ev?.title || '');
      if (!t) return false;
      const pdt = ev?.datetime ? localToInstant(ev.datetime, tz).getTime() : NaN;
      return events.some((e) => {
        if (norm(e.title) !== t) return false;
        if (Number.isNaN(pdt)) return true; // предложение без времени + совпал title → считаем что уже есть
        const et = new Date(e.at).getTime();
        return Number.isFinite(et) && Math.abs(et - pdt) <= 10 * 60_000;
      });
    };
    state.proposals = pending
      .filter((p) => !eventInCalendar(p.event as any))
      .map((p) => ({
        id: p.id,
        kind: 'calendar_event',
        payload: { event: p.event },
      }));
    // Ф3 «day framing» [Task 5, 2026-08-05]: если сейчас активно утро/вечер (activeWindow, T1) —
    // отдаём сохранённую строку (T3) когда она свежая (тот же factsHash что дали бы сейчас
    // buildMorning/EveningFacts) и не dismissed; иначе окно есть, но строки нет/устарела — гоним
    // ленивую async-генерацию (T4) и НЕ ждём её здесь: getState не должен блокироваться на LLM.
    // Абсент-safe: day-framing — вторичная фича; её сбой (например ошибка чтения day_framing из БД)
    // НЕ должен ронять весь trip-state (календарь/дела/предложения). Любая ошибка → просто без
    // dayFraming, ядро состояния возвращается как есть.
    try {
      const dayFramingNow = new Date();
      const window = activeWindow(dayFramingNow, events, tz);
      if (window) {
        const day = localDay(dayFramingNow, tz);
        const row = await this.dayFramingStore.get(userId, day, window);
        const facts =
          window === 'morning'
            ? buildMorningFacts({ now: dayFramingNow, events, tasks, tz })
            : buildEveningFacts({ now: dayFramingNow, events, tasks, tz });
        const fresh = row && row.factsHash === factsHash(facts);
        if (row && !row.dismissed && fresh) {
          state.dayFraming = { kind: window, text: row.text, ...(row.action ? { action: row.action } : {}) };
        } else if (!row || !fresh) {
          // ленивая async-генерация; появится на следующем фетче. НЕ ждём.
          void this.generateFramingAsync(userId, window, events, tasks, dayFramingNow, tz);
        }
      }
    } catch (e: any) {
      this.logger.warn(`day-framing getState skipped: ${e?.message}`);
    }
    return state;
  }

  /**
   * Ф3 «day framing» — генерация тёплой строки на утро/вечер [2026-08-05]: детерминированные
   * факты (buildMorningFacts/buildEveningFacts, T1) → хеш → если факты не менялись с последней
   * генерации (DayFramingStore.get, T3), выходим без похода в LLM; иначе гоним факты в
   * framingPrompt (T2) через ТОТ ЖЕ путь генерации текста ассистента, что и проактивные рутинные
   * пуши — ChatService.generateAgentReply (см. routine-push.service.ts:59 `deliver()`, которая
   * зовёт `this.chat.generateAgentReply(userId, assistantId, prompt)` и возвращает готовый текст
   * от r.linkeon.io). Отдельного/самодельного LLM-клиента здесь нет.
   *
   * v1: `action` всегда null — авто-предложение переноса дела в свободное окно (спека §8) это
   * отдельная итерация; лаунчер уже умеет показывать карточку без action (только [Понятно]).
   *
   * Best-effort: НИКОГДА не бросает наружу — вызывающий (Task 5, getState) не должен падать из-за
   * сбоя генерации/LLM/БД, ошибка только логируется.
   */
  async generateFramingAsync(
    userId: string,
    window: 'morning' | 'evening',
    events: CalEvent[],
    tasks: Task[],
    now: Date,
    tz: string = DEFAULT_TZ,
  ): Promise<void> {
    try {
      const facts =
        window === 'morning'
          ? buildMorningFacts({ now, events, tasks, tz })
          : buildEveningFacts({ now, events, tasks, tz });
      const hash = factsHash(facts);
      const day = localDay(now, tz);
      const existing = await this.dayFramingStore?.get(userId, day, window);
      if (existing && existing.factsHash === hash) return; // факты не изменились — уже есть свежая строка
      // «Путь» — путь, где ассистент реально может позвать инструмент Linkeon:
      // AgentReplyOpts.linkeonTools — явно true.
      const raw = await this.chat?.generateAgentReply(userId, FRAMING_ASSISTANT_ID, framingPrompt(facts), undefined, { linkeonTools: true });
      const text = (raw || '').trim();
      if (!text) return;
      const action = null; // v1 — см. doc-комментарий выше
      await this.dayFramingStore?.upsert(userId, day, window, text, action, hash);
    } catch (e: any) {
      if (e instanceof RelaySessionBusyError) {
        this.logger.log(`day-framing отложен: сессия занята (${window})`);
        return;
      }
      if (e instanceof RelayDrainingError) {
        this.logger.log(`day-framing отложен: релей обновляется (${window})`);
        return;
      }
      this.logger.warn(`day-framing gen failed (${window}): ${e?.message}`);
    }
  }

  /**
   * task_done {uid, done} is the only mutating action left: it marks a real
   * task done/undone via CalendarService (CalDAV VTODO), then the state is
   * recomputed fresh. Older trip-specific kinds (checkin/deadline_update/
   * departed/reminder_done) no longer apply to anything — retired along with
   * the hardcoded TripPlan — and are simply ignored (no-op) rather than
   * erroring, so any stale queued client action can't 400 loudly.
   */
  async applyAction(userId: string, idemKey: string, kind: string, payload: any): Promise<CoPilotState> {
    if (!idemKey) throw new BadRequestException('idemKey required');
    if (!kind) throw new BadRequestException('kind required');

    // Забор на удалённом аккаунте (Task 9): applyAction мутирует задачи и
    // внешние календари (включая ветки, идущие в TalerID напрямую) — удалённый
    // аккаунт не должен менять ни своё, ни тем более чужое состояние.
    const accountState = await this.pg.query(
      `SELECT state FROM user_id WHERE internal_id=$1 LIMIT 1`,
      [userId],
    );
    if (accountState.rows[0]?.state !== 'active') throw new ForbiddenException('account_inactive');

    if (kind === 'task_done') {
      const uid = payload?.uid;
      if (!uid) throw new BadRequestException('uid required');
      // Маршрут по источнику: наш стор (occurrenceDate для рутины) / TalerID (set_task_status) / внешний VTODO (Яндекс).
      const occ = payload?.occurrenceDate ? String(payload.occurrenceDate) : undefined;
      if (payload?.source === 'linkeon') {
        await this.linkeonTasks.setDone(userId, String(uid), Boolean(payload?.done), occ);
      } else if (payload?.source === 'talerid') {
        await this.taleridCalendar.setTaskStatus(userId, String(uid), payload?.done === false ? 'pending' : 'done', occ);
      } else {
        await this.calendar.setTaskDone(userId, String(uid), Boolean(payload?.done));
      }
    } else if (kind === 'routine_done') {
      const uid = payload?.uid;
      if (!uid) throw new BadRequestException('uid required');
      const occ = payload?.occurrenceDate ? String(payload.occurrenceDate) : undefined;
      if (payload?.source === 'talerid') {
        await this.taleridCalendar.setTaskStatus(userId, String(uid), payload?.done === false ? 'pending' : 'done', occ);
      } else {
        await this.linkeonTasks.setDone(userId, String(uid), Boolean(payload?.done), occ);
      }
    } else if (kind === 'task_reschedule') {
      const uid = payload?.uid;
      if (!uid || !payload?.newDue) throw new BadRequestException('uid+newDue required');
      const occ = payload?.occurrenceDate ? String(payload.occurrenceDate) : undefined;
      let moved = true;
      if (payload?.source === 'talerid') {
        moved = (await this.taleridCalendar.rescheduleTask(userId, String(uid), String(payload.newDue), occ)).ok;
      } else {
        await this.linkeonTasks.reschedule(userId, String(uid), String(payload.newDue), occ);
      }
      if (moved) await this.calendar.taskMoved(userId, String(uid), String(payload.newDue), occ);
    } else if (kind === 'task_drop') {
      const uid = payload?.uid;
      if (!uid) throw new BadRequestException('uid required');
      if (payload?.source === 'talerid') {
        await this.taleridCalendar.setTaskStatus(userId, String(uid), 'dropped');
      } else {
        await this.linkeonTasks.drop(userId, String(uid));
      }
    } else if (kind === 'task_rename') {
      // Переименовать дело/рутину по текущему названию (TalerID → update_task, локально → linkeon_tasks).
      const from = String(payload?.from || '').trim();
      const to = String(payload?.to || '').trim();
      if (!from || !to) throw new BadRequestException('from+to required');
      await this.calendar.renameTasksByTitle(userId, from, to);
    } else if (kind === 'task_create') {
      if (!payload?.title) throw new BadRequestException('title required');
      await this.linkeonTasks.create(userId, {
        title: String(payload.title),
        due: payload?.due ? String(payload.due) : undefined,
        deadline: payload?.deadline ? String(payload.deadline) : undefined,
        note: payload?.note ? String(payload.note) : undefined,
        recurrence: payload?.recurrence,
      });
    } else if (kind === 'proposal_accept') {
      // Предложение агента принято из лаунчера [a5131311] — тем же путём, что в вебе (proposal-accept.ts).
      const id = payload?.id;
      if (!id) throw new BadRequestException('id required');
      await acceptProposal(this.calendar, userId, id);
    } else if (kind === 'proposal_dismiss') {
      const id = payload?.id;
      if (!id) throw new BadRequestException('id required');
      await dismissProposal(this.calendar, userId, id);
    } else if (kind === 'day_framing_dismiss') {
      // Карточка «day framing» (Ф3, Task 6) отпущена из лаунчера — [Понятно]. payload {kind: 'morning'|'evening'}.
      const k = payload?.kind;
      if (k !== 'morning' && k !== 'evening') throw new BadRequestException('day_framing_dismiss requires kind');
      const day = localDay(new Date(), await this.tz(userId));
      await this.dayFramingStore.markDismissed(userId, day, k);
    } else if (kind === 'event_delete') {
      // Удаление события из календаря из виджета [удаление 2026-07-29]. payload {uid, source}.
      const uid = payload?.uid;
      if (!uid) throw new BadRequestException('uid required');
      await this.calendar.deleteEvent(userId, String(uid), payload?.source ? String(payload.source) : undefined);
    }

    return this.getState(userId);
  }
}
