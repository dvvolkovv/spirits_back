import { FailedSource } from '../calendar/calendar.types';
// Universal co-pilot types (Task 3). The trip-specific TripPlan schema
// (legs/fuel/roadMarks/deadline/window/geoTriggers-from-coords) has been
// retired — the co-pilot now reasons over the user's real tasks + calendar
// events (see CalendarService). These types are the surviving contract the
// launcher/app already render against.

export interface TripReminder {
  id: string;
  when: string;
  text: string;
  critical: boolean;
  done?: boolean;
}

export interface GeoTrigger {
  id: string;
  lat: number;
  lon: number;
  radiusM: number;
  title: string;
  body: string;
}

export interface TimeTrigger {
  id: string;
  at: string;
  title: string;
  body: string;
}

export interface CoPilotState {
  /**
   * Источники, которые НЕ ответили при сборке этого состояния.
   *
   * ⚠️ Пустой день и недоступный источник выглядели для человека одинаково: коннектор
   * ловил ошибку и возвращал [], лаунчер рисовал пустоту. Владелец 11.10.2026 потерял на
   * этом вечер — событие было в десктопе, а телефон показывал, что его нет (TalerID
   * отвечал 429). Теперь источник называется, и лаунчер говорит, что данные неполные.
   *
   * Отсутствие поля = всё получено. Не подключённый источник сюда НЕ попадает: пустота
   * от него — правда, а не сбой.
   */
  degraded?: string[];
  /**
   * То же самое, но пригодное для ДЕЙСТВИЯ: что именно с источником и что человек может
   * с этим сделать. Имени мало — «Рабочий Outlook» не отвечает на вопрос, идти ли вводить
   * пароль или просто ждать (владелец 30.12.2026: «хочу, чтобы мне написали, чего от меня
   * хотят»). Экран починки в лаунчере читает ИМЕННО это поле.
   *
   * `degraded` рядом остаётся намеренно: установленные сборки знают только его, и отнимать
   * у них единственное сообщение о сбое ради нового поля нельзя.
   */
  degradedDetails?: FailedSource[];
  mode?: 'idle' | 'pre_trip' | 'active' | 'done';
  headline: string;
  sub?: string; // «ближайшее действие»
  contextLines: { icon: string; text: string; tone?: 'ok' | 'warn' | 'crit' }[];
  /**
   * Структурированные события календаря (в дополнение к contextLines, которые несут лишь
   * форматированный текст) — чтобы лаунчер мог РАНЖИРОВАТЬ и показывать «ближайшую встречу»
   * по времени [784fd182]. Отсортированы по времени начала. Старые потребители поле игнорируют.
   */
  events?: { at: string; end?: string; title: string; conflict: boolean; uid?: string; source?: string;
    // деталь для просмотра в лаунчере [2026-09-30]
    description?: string; location?: string; meetingUrl?: string }[];
  /**
   * Модель «твой сегодня» [2026-08-01]. Две зоны: `events` (по времени, в горизонте) и `tasks`
   * (дела/рутины к выполнению — сегодня + просроченные, висят пока не закрыты). `next` — «Дальше»:
   * ближайшее крупное ЗА горизонтом, чтобы не быть слепым, но и не засорять «сегодня». Старые
   * потребители новые поля игнорируют.
   */
  tasks?: {
    uid: string;
    title: string;
    status: 'pending' | 'done' | 'dropped';
    due?: string;
    deadline?: string;
    isRoutine?: boolean;
    occurrenceDate?: string;
    overdue?: boolean;
    doneAt?: string;
    source?: string;
    // деталь для просмотра в лаунчере [2026-09-30]
    note?: string;
    meetingUrl?: string;
  }[];
  next?: { at: string; title: string };
  horizonHours?: number;
  /**
   * Pending-предложения агента [a5131311]: типизированные артефакты (пока `calendar_event`),
   * которые лаунчер показывает карточкой с [Добавить]/[Отклонить]. Absent/[] — нечего предлагать.
   */
  proposals?: { id: string; kind: string; payload: any }[];
  /**
   * Ф3 «day framing» [Task 5, 2026-08-05]: тёплая утренняя/вечерняя строка (+опциональное
   * proposal-действие), появляется только когда активно окно (day-framing.ts:activeWindow) И
   * есть свежая недемиссед строка в DayFramingStore. Absent-safe: нет окна / нет строки /
   * dismissed → поле просто отсутствует, генерация в этом случае лишь запускается async (не блокирует).
   */
  dayFraming?: { kind: 'morning' | 'evening'; text: string; action?: { kind: 'proposal'; proposalId: string } };
  reminders: TripReminder[];
  geoTriggers: GeoTrigger[];
  timeTriggers: TimeTrigger[];
  version: number;
  serverTime: string;
}
