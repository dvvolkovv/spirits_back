/**
 * Авария релея — когда ассистенты чатов отвечают через запасную модель, а не
 * через Claude. Пишет её сторож (relay-qwen-monitor.service.ts) в журнал
 * monitor_alert_state, читает ИИ-поддержка (support.service.ts).
 *
 * Зачем поддержке: 15.12.2026 человек пожаловался, что ответы стали в пять раз
 * дороже и дольше. Шли сутки аварии, но поддержка видела только проверку
 * локального CLI («anthropic: healthy»), ответила «всё работает штатно» и
 * отправила человека нажать «Чистый лист» — мимо причины (бэклог b845f01a).
 *
 * Три строки журнала, миграции не нужно:
 *  - COMPONENT — alerted=true, пока авария идёт; updated_at двигают напоминания,
 *    а в конце аварии — отбой (alerted=false, updated_at = конец);
 *  - SINCE — начало идущей аварии (updated_at); в конце сбрасывается;
 *  - LAST_SINCE — начало последней закончившейся: сторож переносит его из
 *    SINCE в момент отбоя, иначе начало прошлой аварии терялось бы, и снимает
 *    (alerted=false) в начале следующей.
 */
export const RELAY_FALLBACK_COMPONENT = 'relay_qwen_fallback';
export const RELAY_FALLBACK_SINCE = 'relay_qwen_fallback_since';
export const RELAY_FALLBACK_LAST_SINCE = 'relay_qwen_fallback_last_since';

/** Сколько поддержка помнит закончившуюся аварию: жалобы приходят и через дни. */
export const RECENT_INCIDENT_MS = 7 * 24 * 3600_000;

export interface RelayIncident {
  /** true — авария идёт сейчас. */
  active: boolean;
  /** Начало аварии; null — неизвестно. */
  since: Date | null;
  /** Конец аварии; null — идёт. */
  endedAt: Date | null;
}

interface PgLike {
  query: (sql: string, params?: any[]) => Promise<{ rows: any[] }>;
}

const toDate = (v: unknown): Date | null => {
  if (!v) return null;
  const d = new Date(v as any);
  return Number.isFinite(d.getTime()) ? d : null;
};

/**
 * Идущая авария или закончившаяся за RECENT_INCIDENT_MS; null — аварий не было.
 * Ошибку базы не глотает: вызывающий решает, что показать без журнала.
 */
export async function readRelayIncident(pg: PgLike, now: number = Date.now()): Promise<RelayIncident | null> {
  const r = await pg.query(
    'SELECT component, alerted, updated_at FROM monitor_alert_state WHERE component = ANY($1::text[])',
    [[RELAY_FALLBACK_COMPONENT, RELAY_FALLBACK_SINCE, RELAY_FALLBACK_LAST_SINCE]],
  );
  const row = (c: string) => r.rows.find((x: any) => x.component === c);
  const main = row(RELAY_FALLBACK_COMPONENT);
  if (!main) return null;
  const mainAt = toDate(main.updated_at);
  if (main.alerted === true) {
    const since = row(RELAY_FALLBACK_SINCE);
    return { active: true, since: since?.alerted === true ? toDate(since.updated_at) : null, endedAt: null };
  }
  if (!mainAt || now - mainAt.getTime() > RECENT_INCIDENT_MS) return null;
  // LAST_SINCE сторож снимает в начале каждой аварии и ставит при отбое: снятая
  // строка — начало не записано, а не начало прошлой аварии.
  const lastRow = row(RELAY_FALLBACK_LAST_SINCE);
  const last = lastRow?.alerted === true ? toDate(lastRow.updated_at) : null;
  return { active: false, since: last && last.getTime() < mainAt.getTime() ? last : null, endedAt: mainAt };
}

/** «15.12 12:15 МСК» — поддержка и владелец сверяют время жалобы по Москве. */
export function mskStamp(d: Date): string {
  const s = d.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  return `${s.replace(',', '')} МСК`;
}
