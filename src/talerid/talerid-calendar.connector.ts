import { Injectable, Logger } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { TalerIdOauthService } from './talerid-oauth.service';
import { expandOccurrences, Recurrence } from '../calendar/recurrence';
import { CalEvent, EVENT_REMINDER_MIN, ProposedEvent, Task, TaskState } from '../calendar/calendar.types';
import { detectMeetingUrl, pickMeetingUrl, normDetail } from '../calendar/meeting-url';
import { DEFAULT_TZ, instantToLocal, localDay, localToInstant, offsetIso } from '../common/timezone';


function mcpBaseUrl(): string {
  const base = process.env.TALERID_BASE_URL || 'https://staging.id.taler.tirol';
  return `${base.replace(/\/$/, '')}/mcp`;
}

/** Конец события: +durationMin к началу, со смещением пояса на момент конца (create_calendar_event ждёт ISO со смещением). */
function endOffsetIso(startOffsetIso: string, durationMin: number, tz: string): string {
  const end = new Date(new Date(startOffsetIso).getTime() + durationMin * 60_000);
  return offsetIso(instantToLocal(end, tz), tz);
}

/**
 * TalerID не подключён у этого пользователя.
 *
 * ⚠️ Это НЕ сбой, а законное «источника нет»: пустой календарь тут — правда. Отличать от
 * сбоя обязательно, потому что реакция разная: про неподключённый источник человеку
 * говорить нечего, а про недозвон — обязательно (иначе он видит пустоту и думает, что
 * события пропали; ровно это и случилось у владельца 11.10.2026 при 429 от TalerID).
 */
export class NotConnected extends Error {
  constructor() {
    super('talerid: not connected (no access token)');
    this.name = 'NotConnected';
  }
}

/**
 * Источник не ответил: таймаут, 429, транспортная ошибка. Человеку это показываем.
 *
 * <p>⚠️ Ошибка НЕСЁТ последний удачный ответ, если он есть. Почему так, а не «вернуть кэш
 * вместо ошибки»: вызывающий обязан знать, что источник лёг, — иначе он не назовёт его
 * человеку, и устаревшие события будут выглядеть свежими. Решение «показать старое»
 * принимает тот, кто рисует экран, а не тот, кто ходил в сеть.
 */
export class SourceUnavailable extends Error {
  /** Последний успешный ответ этого источника и когда он был получен. */
  lastGood?: { at: Date; items: any[] };

  constructor(readonly source: string, cause: unknown, lastGood?: { at: Date; items: any[] }) {
    super(`${source}: ${(cause as any)?.message || cause}`);
    this.name = 'SourceUnavailable';
    this.lastGood = lastGood;
  }
}

/**
 * Последний удачный ответ на пользователя — в памяти процесса.
 *
 * <p>Повод: 429 от TalerID держался у владельца часами, и всё это время календарь был
 * пуст, хотя ещё утром данные приходили. Ретрай тут не помощник: 429 — это «слишком
 * часто», и повтор делает ровно то, на что жалуется источник.
 *
 * <p>Почему в памяти, а не в БД: ценность у кэша — часы, а не дни; после рестарта
 * процесса устаревший день не нужен никому. Это осознанный предел, а не упущение:
 * деплой гасит кэш, и первый запрос после него при лежащем источнике снова даст пустоту.
 */
const LAST_GOOD_TTL_MS = 12 * 60 * 60 * 1000;

class LastGood {
  private readonly byKey = new Map<string, { at: Date; items: any[] }>();

  put(key: string, items: any[]): void {
    this.byKey.set(key, { at: new Date(), items });
  }

  get(key: string): { at: Date; items: any[] } | undefined {
    const hit = this.byKey.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at.getTime() > LAST_GOOD_TTL_MS) {
      this.byKey.delete(key);
      return undefined;   // вчерашний день хуже честной пустоты
    }
    return hit;
  }
}
/**
 * Task 4 — TalerID calendar connector, implemented over the TalerID MCP server (`mcp:calendar`
 * scope). TalerID's MCP is stateless Streamable HTTP (POST-only, no session) — every call opens
 * a fresh transport+client, authenticated with a per-user Bearer access token from
 * TalerIdOauthService, and closes the transport afterwards.
 *
 * Only implements the event subset of CalendarConnector (list/create) — TalerID has no tasks
 * concept and no RRULE, so a recurring/multi-date ProposedEvent is expanded into N individual
 * create_calendar_event calls via expandOccurrences (reused from src/calendar/recurrence.ts).
 *
 * ⚠️ Сбой НЕ превращается в пустоту (так было до 11.10.2026, и владелец видел пустой день
 * вместо ошибки при 429). «Не подключён» → `[]`, это правда; любой другой сбой →
 * SourceUnavailable, с последним удачным ответом внутри, если он есть.
 */
@Injectable()
export class TalerIdCalendarConnector {
  private readonly logger = new Logger(TalerIdCalendarConnector.name);
  /** Последний удачный ответ по (пользователь, метод) — подпорка на время 429. */
  private readonly lastGood = new LastGood();

  constructor(private readonly oauth: TalerIdOauthService) {}

  /**
   * Get a fresh mcp:calendar access token, open a stateless Streamable HTTP transport+client
   * carrying it as a Bearer header, call the named tool, and parse the JSON out of the single
   * `text` content block TalerID always returns. Throws on: no token (not connected), an
   * `isError` tool result, or a transport/JSON-RPC failure — callers decide how to degrade.
   */
  protected async callTool(userId: string, name: string, args: Record<string, any>): Promise<any> {
    const token = await this.oauth.getBackendAccessToken(userId);
    if (!token) throw new NotConnected();

    const transport = new StreamableHTTPClientTransport(new URL(mcpBaseUrl()), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'linkeon-talerid-connector', version: '1.0.0' });
    try {
      await client.connect(transport);
      const result: any = await client.callTool({ name, arguments: args });
      if (result?.isError) {
        const msg = result?.content?.[0]?.text ?? 'unknown MCP error';
        throw new Error(`talerid mcp ${name} isError: ${msg}`);
      }
      const text = result?.content?.[0]?.text;
      return typeof text === 'string' ? JSON.parse(text) : text;
    } finally {
      try { await client.close(); } catch { /* best-effort cleanup */ }
      try { await transport.close(); } catch { /* best-effort cleanup */ }
    }
  }

  async listEvents(userId: string, start: Date, end: Date): Promise<CalEvent[]> {
    try {
      // TalerID's list_calendar_events filters on DATE-ONLY strings (YYYY-MM-DD),
      // NOT full ISO datetimes — passing a datetime returns nothing on a real
      // account (verified live: raw date-only query finds events, datetime finds
      // 0). Callers pass precise Date windows (co-pilot day view, findConflicts
      // intraday ±3h), so collapse to dates and guarantee to > from (an intraday
      // window would otherwise give from==to and miss the day). Over-fetching to
      // day granularity is harmless — callers re-filter by each event's precise at.
      const from = start.toISOString().slice(0, 10);
      let to = end.toISOString().slice(0, 10);
      if (to <= from) {
        to = new Date(new Date(`${from}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10);
      }
      const raw = await this.callTool(userId, 'list_calendar_events', { from, to });
      const events = Array.isArray(raw) ? raw : Array.isArray(raw?.events) ? raw.events : [];
      const out: CalEvent[] = [];
      for (const ev of events) {
        if (!ev?.startAt) continue;
        const startMs = new Date(ev.startAt).getTime();
        if (Number.isNaN(startMs)) continue; // skip ONE malformed row, keep the rest (don't drop the batch)
        const item: CalEvent = {
          at: new Date(startMs).toISOString(),
          title: String(ev.title || '').trim() || 'Событие',
          source: 'talerid',
          uid: ev.id,
        };
        if (ev.endAt) {
          const endMs = new Date(ev.endAt).getTime();
          if (!Number.isNaN(endMs)) item.end = new Date(endMs).toISOString();
        }
        // Деталь для просмотра в лаунчере [2026-09-30].
        const description = normDetail(ev.description ?? ev.note);
        const location = normDetail(ev.location);
        if (description) item.description = description;
        if (location) item.location = location;
        const meetingUrl = pickMeetingUrl(description, location);
        if (meetingUrl) item.meetingUrl = meetingUrl;
        out.push(item);
      }
      this.lastGood.put(`events:${userId}`, out);
      return out;
    } catch (e: any) {
      if (e instanceof NotConnected) {
        this.logger.debug(`talerid listEvents: не подключён у ${userId} — пустой календарь это правда`);
        return [];
      }
      // ⚠️ Раньше здесь был `return []`, и человек видел пустой календарь вместо ошибки.
      // Владелец 11.10.2026: «в десктопе есть, телефон не видит» — это был 429 от TalerID.
      // Последний удачный ответ отдаём вызывающему ВМЕСТЕ с ошибкой: он покажет события
      // и назовёт источник недоступным. Молча подменить свежие данные старыми нельзя.
      const kept = this.lastGood.get(`events:${userId}`);
      this.logger.warn(`talerid listEvents НЕДОСТУПЕН для ${userId}: ${e?.message}`
        + (kept ? ` — отдаём последний удачный ответ от ${kept.at.toISOString()}` : ' — подпорки нет'));
      throw new SourceUnavailable('TalerID', e, kept);
    }
  }

  async createEvent(userId: string, event: ProposedEvent, tz: string = DEFAULT_TZ, key?: string): Promise<{ created: number; failed: number; ids: string[] }> {
    const occurrences = expandOccurrences({
      datetime: event.datetime,
      recurrence: event.recurrence,
      dates: event.dates,
    });
    const durationMin = event.durationMin ?? 60;

    let created = 0;
    let failed = 0;
    const ids: string[] = [];

    for (const occ of occurrences) {
      const startAt = offsetIso(occ, tz);
      const args: Record<string, any> = {
        title: event.title,
        type: 'EVENT',
        startAt,
        endAt: endOffsetIso(startAt, durationMin, tz),
      };
      if (event.note) args.description = event.note;
      if (key) args.idempotency_key = `lk-${key}-${occ}`;
      // Просроченное напоминание Taler ID шлёт сразу, поэтому о прошедшем не просим, а о встрече
      // в ближайшие полчаса — за минуту до начала.
      const minutesLeft = (Date.parse(startAt) - Date.now()) / 60_000;
      if (minutesLeft > 0) args.reminder_minutes_before = minutesLeft > EVENT_REMINDER_MIN ? EVENT_REMINDER_MIN : 1;

      try {
        const result = await this.callTool(userId, 'create_calendar_event', args);
        created++;
        if (result?.id) ids.push(result.id);
      } catch (e: any) {
        failed++;
        this.logger.debug(`talerid createEvent occurrence ${occ} failed for user ${userId}: ${e?.message}`);
      }
    }

    return { created, failed, ids };
  }

  /**
   * Создать ДЕЛО/РУТИНУ в TalerID (MCP create_task, live на PROD, scope mcp:calendar). В отличие от
   * createEvent (бьёт серию на N событий), рекуррентное дело = ОДНА задача с recurrence — TalerID сам
   * разворачивает её во вхождения (TaskOccurrence) при чтении. Форма recurrence §3.3 совпадает с
   * внутренней Recurrence Линкеона один-в-один. idempotencyKey → дедуп (повторный вызов вернёт ту же
   * задачу, не создаст дубль). Возвращает uid созданной задачи. ⚠️ uid↔id асимметрия: create/list
   * отдают `uid`, а write-инструменты берут `id` — вызывающий кладёт uid как id при записях.
   */
  async createTask(
    userId: string,
    task: { title: string; due?: string; deadline?: string; note?: string; recurrence?: Recurrence; idempotencyKey?: string },
  ): Promise<{ ok: boolean; uid?: string; error?: string }> {
    const args: Record<string, any> = { title: task.title };
    if (task.due) args.due = task.due;
    if (task.deadline) args.deadline = task.deadline;
    if (task.note) args.note = task.note;
    if (task.recurrence) args.recurrence = task.recurrence;
    if (task.idempotencyKey) args.idempotency_key = task.idempotencyKey;
    try {
      const result = await this.callTool(userId, 'create_task', args);
      return { ok: true, uid: result?.uid ?? result?.id };
    } catch (e: any) {
      this.logger.debug(`talerid createTask failed for user ${userId}: ${e?.message}`);
      return { ok: false, error: 'Не удалось создать дело в TalerID' };
    }
  }

  /**
   * Изменить дело/рутину в TalerID (MCP update_task): title/due/deadline/note/recurrence.
   * ⚠️ update_task берёт `id` (не uid) — вызывающий передаёт uid из listTasks как id. Best-effort.
   */
  async updateTask(
    userId: string,
    id: string,
    patch: { title?: string; due?: string; deadline?: string; note?: string; recurrence?: Recurrence | null },
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.callTool(userId, 'update_task', { id, ...patch });
      return { ok: true };
    } catch (e: any) {
      this.logger.debug(`talerid updateTask ${id} failed for user ${userId}: ${e?.message}`);
      return { ok: false, error: 'Не удалось изменить дело в TalerID' };
    }
  }

  /**
   * Удалить событие в TalerID по его id (uid из listEvents == ev.id) через MCP delete_calendar_event
   * [удаление 2026-07-29, owner подтвердил поддержку]. Best-effort: ошибка MCP → {ok:false}.
   */
  async deleteEvent(userId: string, id: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.callTool(userId, 'delete_calendar_event', { id });
      return { ok: true };
    } catch (e: any) {
      this.logger.debug(`talerid deleteEvent ${id} failed for user ${userId}: ${e?.message}`);
      return { ok: false, error: 'Не удалось удалить событие' };
    }
  }

  // ---- Задачи/рутины TalerID [Фаза 2 спеки, live на PROD 2026-08-02: list_tasks/set_task_status/
  //      update_task, scope mcp:calendar]. Зеркалит форму linkeon-tasks.list (→ зона «Дела»
  //      применяет ту же логику). Best-effort: не подключён / ошибка MCP → []/{ok:false}. ----

  async listTasks(userId: string, start: Date, end: Date, now: Date, tz: string = DEFAULT_TZ): Promise<Task[]> {
    let schedErr: any = null;
    let flatErr: any = null;
    try {
      const from = start.toISOString().slice(0, 10);
      let to = end.toISOString().slice(0, 10);
      if (to <= from) to = new Date(new Date(`${from}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10);
      // РЕКУРРЕНТНЫЕ рутины (recurrence + occurrences — напр. ежедневный уход за лицом) TalerID отдаёт
      // в list_schedule, а НЕ в list_tasks: последний вернёт лишь плоские инстансы без recurrence, и
      // код разворота рутин ниже получит пустоту (рутины молча исчезают). Поэтому рутины читаем из
      // list_schedule.tasks, а РАЗОВЫЕ дела — из list_tasks. Каждый вызов best-effort: падение одной
      // половины не должно ронять другую. Если обе пусты — деградируем в [] (как раньше).
      const [sched, flat] = await Promise.all([
        this.callTool(userId, 'list_schedule', { from, to }).catch((e: any) => {
          this.logger.debug(`talerid list_schedule degraded for user ${userId}: ${e?.message}`);
          return e instanceof NotConnected ? null : (schedErr = e, null);
        }),
        this.callTool(userId, 'list_tasks', { from, to, includeDone: true }).catch((e: any) => {
          this.logger.debug(`talerid list_tasks degraded for user ${userId}: ${e?.message}`);
          return e instanceof NotConnected ? null : (flatErr = e, null);
        }),
      ]);
      // ⚠️ Обе половины недоступны — это сбой источника, а не «дел нет». Одна из двух —
      // ещё терпимо: вторая принесёт свою часть, и список будет неполным, но не пустым.
      if (schedErr && flatErr) throw new SourceUnavailable('TalerID', schedErr);
      const schedTasks = Array.isArray(sched?.tasks) ? sched.tasks : [];
      const flatRows = Array.isArray(flat) ? flat : Array.isArray(flat?.tasks) ? flat.tasks : [];
      // Рутины — из schedule (в нём recurrence+occurrences). ⚠️ list_schedule отдаёт НЕ ТОЛЬКО
      // рутины, но и РАЗОВЫЕ дела (напр. «заполнить паспорт»), и те же разовые есть в list_tasks →
      // дедуп ТОЛЬКО по recurring-uid плодил дубль одноразовой задачи (owner 2026-09-20). Поэтому
      // из list_tasks берём НЕрекуррентные дела, uid которых ещё НЕ отдал schedule (любой, не только
      // рутинный).
      const schedUids = new Set(
        schedTasks.map((t: any) => t?.uid).filter((u: any) => !!u),
      );
      const rows = [
        ...schedTasks,
        ...flatRows.filter((t: any) => !t?.recurrence && !schedUids.has(t?.uid)),
      ];
      const out: Task[] = [];
      const toMs = end.getTime();
      const today = localDay(now, tz);
      for (const t of rows) {
        if (!t?.uid) continue;
        const title = String(t.title || '').trim() || 'Дело';
        const deadline = t.deadline ? new Date(t.deadline).toISOString() : undefined;
        // Деталь для просмотра в лаунчере [2026-09-30]: заметка дела + ссылка из неё.
        const note = normDetail(t.note ?? t.description);
        const meetingUrl = detectMeetingUrl(note);
        const detail: Partial<Task> = {
          ...(note ? { note } : {}),
          ...(meetingUrl ? { meetingUrl } : {}),
        };
        if (t.recurrence && Array.isArray(t.occurrences)) {
          // Рутина: поштучные вхождения; прошедшие дни не тащим (сброс каждый день), skipped прячем,
          // done показываем только сегодня (приглушённо), pending — висит.
          for (const o of t.occurrences) {
            const occDate: string = o?.occurrenceDate;
            if (!occDate || occDate < today) continue;
            const st = o?.status || 'pending';
            if (st === 'skipped') continue;
            // Время-суток вхождения берём из базового due рутины (утро/вечер и т.п.), а НЕ хардкодим
            // 09:00 — иначе утренняя и вечерняя рутина обе показывались в 9:00 (bug 2026-08-30).
            // dueOverride (перенос конкретного вхождения) имеет приоритет. Зеркалит linkeon-tasks.
            const timeOfDay = t.due ? instantToLocal(new Date(t.due), tz).slice(11) : '09:00:00';
            const instant = o?.dueOverride ? new Date(o.dueOverride) : localToInstant(`${occDate}T${timeOfDay}`, tz);
            if (Number.isNaN(instant.getTime()) || instant.getTime() > toMs) continue;
            if (st === 'done') {
              if (occDate === today) {
                out.push({ uid: t.uid, title, due: instant.toISOString(), done: true, status: 'done', isRoutine: true, occurrenceDate: occDate, doneAt: o?.doneAt ? new Date(o.doneAt).toISOString() : instant.toISOString(), source: 'talerid', ...detail });
              }
            } else {
              out.push({ uid: t.uid, title, due: instant.toISOString(), deadline, done: false, status: 'pending', isRoutine: true, occurrenceDate: occDate, source: 'talerid', ...detail });
            }
          }
        } else {
          // Разовое дело: pending (без срока / в окне / просрочено) висит; done-сегодня приглушённо.
          const done = t.status === 'done';
          const due = t.due ? new Date(t.due).toISOString() : undefined;
          if (done) {
            if (t.doneAt && localDay(new Date(t.doneAt), tz) === today) {
              out.push({ uid: t.uid, title, due, deadline, done: true, status: 'done', doneAt: new Date(t.doneAt).toISOString(), source: 'talerid', ...detail });
            }
          } else if (t.status !== 'dropped' && (!due || new Date(due).getTime() <= toMs)) {
            out.push({ uid: t.uid, title, due, deadline, done: false, status: 'pending', source: 'talerid', ...detail });
          }
        }
      }
      this.lastGood.put(`tasks:${userId}`, out);
      return out;
    } catch (e: any) {
      if (e instanceof NotConnected) {
        this.logger.debug(`talerid listTasks: не подключён у ${userId}`);
        return [];
      }
      const kept = this.lastGood.get(`tasks:${userId}`);
      this.logger.warn(`talerid listTasks НЕДОСТУПЕН для ${userId}: ${e?.message}`
        + (kept ? ` — отдаём последний удачный ответ от ${kept.at.toISOString()}` : ' — подпорки нет'));
      throw new SourceUnavailable('TalerID', e, kept);
    }
  }

  /**
   * Что с делом сейчас; day — день рутины (дата UTC, как её считает Taler ID). null — узнать не
   * удалось: «не ответил» нельзя принять за «удалено», иначе напоминание пропало бы.
   */
  async taskState(userId: string, id: string, day?: string): Promise<TaskState | null> {
    const from = day ?? new Date().toISOString().slice(0, 10);
    const to = new Date(Date.parse(`${from}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    let rows: any;
    try {
      const raw = await this.callTool(userId, 'list_tasks', { from, to, includeDone: true });
      rows = Array.isArray(raw) ? raw : raw?.tasks;
    } catch (e: any) {
      this.logger.warn(`talerid taskState ${id} для ${userId}: ${e?.message}`);
      return null;
    }
    if (!Array.isArray(rows)) return null;
    const t = rows.find((x: any) => x?.uid === id);
    if (!t || t.status === 'done' || t.status === 'dropped') return { state: 'gone' };
    const occ = day ? t.occurrences?.find((o: any) => o?.occurrenceDate === day) : undefined;
    if (occ?.status && occ.status !== 'pending') return { state: 'closed' };
    const due = t.recurrence ? occ?.dueOverride : t.due;
    return { state: 'open', title: String(t.title ?? ''), ...(due ? { due: new Date(due) } : {}) };
  }

  async setTaskStatus(userId: string, id: string, status: 'done' | 'pending' | 'dropped', occurrenceDate?: string): Promise<{ ok: boolean }> {
    try {
      const args: Record<string, any> = { id, status };
      if (occurrenceDate) args.occurrenceDate = occurrenceDate; // рутина: конкретный день (§3.4)
      await this.callTool(userId, 'set_task_status', args);
      return { ok: true };
    } catch (e: any) {
      this.logger.debug(`talerid set_task_status ${id} failed for user ${userId}: ${e?.message}`);
      return { ok: false };
    }
  }

  // Перенос: у TalerID нет per-occurrence-reschedule инструмента (dueOverride есть в модели, но tool —
  // нет). Разовое двигаем через update_task(due). Перенос вхождения рутины — best-effort no-op.
  async rescheduleTask(userId: string, id: string, newDue: string, occurrenceDate?: string): Promise<{ ok: boolean }> {
    if (occurrenceDate) return { ok: false };
    try {
      await this.callTool(userId, 'update_task', { id, due: newDue });
      return { ok: true };
    } catch (e: any) {
      this.logger.debug(`talerid update_task ${id} failed for user ${userId}: ${e?.message}`);
      return { ok: false };
    }
  }

}
