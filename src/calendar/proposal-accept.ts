import type { CalendarService } from './calendar.service';
import type { ProposedEvent } from './calendar.types';

export type ProposalOutcome =
  | 'accepted' | 'dismissed' | 'already_accepted' | 'already_dismissed' | 'not_found' | 'failed';

/** Что человек вправе поправить в карточке до «Добавить». */
export interface ProposalEdits {
  /** null — время стёрли (делу оно не обязательно). */
  datetime?: string | null;
  durationMin?: number;
  kind?: 'event' | 'task';
}

export interface ProposalResult {
  outcome: ProposalOutcome;
  created?: number;
  failed?: number;
  error?: string;
  /** Встреча записана у нас: календарь не подключён. */
  storedIn?: 'linkeon';
  /** true — напомним сами; false — записали, а напоминание не завелось; нет поля — не о чем. */
  reminder?: boolean;
  /** already_accepted: что записано на самом деле — правки опоздавшего не применены. */
  event?: ProposedEvent;
  kind?: 'event' | 'task';
}

type Calendar = Pick<
  CalendarService,
  'setProposalStatus' | 'getProposal' | 'revertProposalToPending' | 'createEvent' | 'createTaskFromProposal' | 'remindAbout'
>;

/** Две недели: конференция или поездка длиннее суток — тоже событие. */
const MAX_DURATION_MIN = 20_160;

const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

/** Правки приходят из браузера: берём только известные поля и только годные значения. */
function cleanEdits(raw: ProposalEdits | undefined): ProposalEdits {
  const out: ProposalEdits = {};
  if (typeof raw?.datetime === 'string' && LOCAL_DATETIME.test(raw.datetime)) {
    out.datetime = raw.datetime.length === 16 ? `${raw.datetime}:00` : raw.datetime;
  }
  if (raw?.datetime === null) out.datetime = null;
  const min = raw?.durationMin;
  if (typeof min === 'number' && Number.isInteger(min) && min >= 5 && min <= MAX_DURATION_MIN) out.durationMin = min;
  if (raw?.kind === 'event' || raw?.kind === 'task') out.kind = raw.kind;
  return out;
}

/**
 * Принять предложение ассистента — один путь для веба, лаунчера и Telegram.
 *
 * Сначала атомарно pending → accepted, и записывает только тот, кто перевёл:
 * второе нажатие, вторая вкладка и второе устройство дубля не создают. До
 * 28.12.2026 веб-карточка писала событие напрямую, предложение оставалось
 * «ждущим», и после перезагрузки страницы его добавляли ещё раз. Запись не
 * удалась — предложение возвращается в ожидание.
 */
export async function acceptProposal(
  calendar: Calendar, userId: string, id: string, edits?: ProposalEdits,
): Promise<ProposalResult> {
  if (!(await calendar.setProposalStatus(userId, id, 'accepted', cleanEdits(edits)))) return closed(calendar, userId, id);

  let error = 'Не удалось записать';
  try {
    const p = await calendar.getProposal(userId, id);
    if (p?.kind === 'task') {
      const stored = await calendar.createTaskFromProposal(userId, p.event, id);
      if (stored) {
        return { outcome: 'accepted', created: p.event.dates?.length || 1, failed: 0, reminder: await calendar.remindAbout(userId, id, stored) };
      }
    } else if (p && !p.event.datetime && !p.event.dates?.length) {
      error = 'Укажите дату и время события';
    } else if (p) {
      const r = await calendar.createEvent(userId, p.event, id);
      if (r.ok) {
        return {
          outcome: 'accepted', created: r.created ?? 1, failed: r.failed ?? 0,
          ...(r.stored ? { storedIn: 'linkeon' as const, reminder: await calendar.remindAbout(userId, id, r.stored) } : {}),
        };
      }
      error = r.error || error;
    }
  } catch {
    // Причину сервисы календаря пишут в журнал сами; человеку — общий текст.
  }
  await calendar.revertProposalToPending(userId, id);
  return { outcome: 'failed', error };
}

export async function dismissProposal(calendar: Calendar, userId: string, id: string): Promise<ProposalResult> {
  if (await calendar.setProposalStatus(userId, id, 'dismissed')) return { outcome: 'dismissed' };
  return closed(calendar, userId, id);
}

/** Предложение уже не ждёт — его настоящий итог, а не общее «не получилось». */
async function closed(calendar: Calendar, userId: string, id: string): Promise<ProposalResult> {
  const p = await calendar.getProposal(userId, id);
  if (p?.status === 'accepted') return { outcome: 'already_accepted', kind: p.kind, event: p.event };
  if (p?.status === 'dismissed') return { outcome: 'already_dismissed' };
  return { outcome: 'not_found' };
}
