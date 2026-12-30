import { Recurrence } from './recurrence';

/** За сколько минут напоминаем о встрече — и когда просим календарь, и когда напоминаем сами. */
export const EVENT_REMINDER_MIN = 30;

export interface CalEvent {
  at: string;        // ISO instant (UTC)
  end?: string;
  title: string;
  source: string;    // 'yandex' | 'corp' | ...
  uid?: string;
  // --- деталь для просмотра в лаунчере без ухода в приложение [2026-09-30] ---
  description?: string; // текст/повестка события (без обрезки)
  location?: string;    // место (может содержать и ссылку)
  meetingUrl?: string;  // распознанная ссылка на встречу (Zoom/Meet/Teams/Telemost/…)
}

export interface ProposedEvent {
  title: string;
  datetime: string;  // местное время человека без смещения, e.g. "2026-07-20T15:00:00"
  durationMin?: number;
  note?: string;
  recurrence?: Recurrence;
  dates?: string[];
}

/** Что записано по предложению и о чём напоминаем сами; `event` — с датой именно этой записи. */
export interface StoredRecord {
  source: 'linkeon_task' | 'talerid_task' | 'linkeon_event';
  uid?: string;
  event: Pick<ProposedEvent, 'title' | 'recurrence'> & { datetime?: string };
}

/** Ближайшее напоминание — как его видит ассистент (manage_routine, action=list). */
export interface PendingReminder {
  id: string;
  title: string;
  kind: 'task' | 'meeting';
  /** Когда напомним, местное время. */
  at: string;
  /** Начало встречи, местное время. */
  starts?: string;
  repeat?: Recurrence;
}

/** Дело перед напоминанием. gone — закрыто или удалено целиком, closed — закрыт один день рутины. */
export type TaskState = { state: 'open'; title: string; due?: Date } | { state: 'closed' } | { state: 'gone' };

export interface Task {
  uid: string;
  title: string;
  due?: string;           // мягкий ориентир по времени (ISO)
  done: boolean;
  source: string;
  // --- модель «твой сегодня» [2026-08-01], все опциональны (обратная совместимость с CalDAV/TalerID) ---
  deadline?: string;      // жёсткий срок, отдельно от due
  recurrence?: Recurrence;// задано → это рутина (повторяющееся дело)
  status?: 'pending' | 'done' | 'dropped';
  isRoutine?: boolean;    // явный флаг (стор Линкеона выставляет при разворачивании серии)
  occurrenceDate?: string;// YYYY-MM-DD: за какой день эта отметка (рутина)
  doneAt?: string;        // ISO: когда закрыто (сервер ставит; для «сделано сегодня» + аналитики)
  note?: string;          // описание/заметка дела — для просмотра детали в лаунчере [2026-09-30]
  meetingUrl?: string;    // ссылка из заметки, если есть
}

export interface ProposedTask {
  title: string;
  datetime?: string; // местное время человека без смещения, e.g. "2026-07-20T09:00:00"
  note?: string;
}

export interface CalendarCreds {
  baseUrl: string;
  username: string;
  appPassword: string;
  collectionUrl?: string;
  taskCollectionUrl?: string;
  /** Пояс человека (IANA): в нём записываются его события и дела. Нет — DEFAULT_TZ. */
  tz?: string;
}

export interface CalendarConnector {
  test(creds: CalendarCreds): Promise<boolean>;
  listEvents(creds: CalendarCreds, start: Date, end: Date): Promise<CalEvent[]>;
  createEvent(creds: CalendarCreds, event: ProposedEvent, uid?: string): Promise<{ created: number; failed: number; uids: string[]; error?: string }>;
  discoverCollection(creds: CalendarCreds): Promise<string | null>;
  discoverTaskCollection(creds: CalendarCreds): Promise<string | null>;
  createTask(creds: CalendarCreds, task: ProposedTask): Promise<{ uid: string }>;
  listTasks(creds: CalendarCreds, start: Date, end: Date): Promise<Task[]>;
  setTaskDone(creds: CalendarCreds, uid: string, done: boolean): Promise<boolean>;
}

/**
 * Что именно случилось с источником — ответ на единственный вопрос, который человека
 * волнует: «а мне-то что делать». auth — нас не пускают (пароль сменился или истёк),
 * unreachable — не достучались, rate_limited — упёрлись в лимит, unknown — не опознали.
 */
export type SourceTrouble = 'auth' | 'unreachable' | 'rate_limited' | 'unknown';

/**
 * ⚠️ Действие предлагается ТОЛЬКО когда оно человеческое. «Войди заново» там, где виноват
 * наш собственный лимит, — ложное задание: человек тратит время впустую и перестаёт верить
 * сообщению, которое в следующий раз окажется настоящим. Нечего делать — честный 'none'.
 */
export type SourceAction = 'signin' | 'relink' | 'none';

/** Упавший подысточник так, как о нём рассказывают человеку и экрану. */
export interface FailedSource {
  /** Стабильный id для экрана: exchange | caldav | ics | talerid | linkeon. */
  kind: string;
  /** Имя для человека: «Рабочий Outlook». */
  name: string;
  trouble: SourceTrouble;
  action: SourceAction;
}
