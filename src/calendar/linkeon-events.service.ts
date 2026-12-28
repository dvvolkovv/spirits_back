import { Injectable } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';
import { instantToLocal, localToInstant } from '../common/timezone';
import { CalEvent, ProposedEvent } from './calendar.types';
import { expandOccurrences, nextOccurrence } from './recurrence';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Больше вхождений одной серии в окно не отдаём: окно чтения — не больше года. */
const MAX_IN_WINDOW = 400;

/**
 * Встречи тех, у кого календарь не подключён. Раньше их предложение пропадало: 76 из 144
 * предложений на проде (28.12.2026) карточка встречала просьбой подключить календарь.
 * Хранится само предложение и пояс, в котором его приняли: переезд человека не сдвигает
 * назначенные встречи.
 */
@Injectable()
export class LinkeonEventsService {
  constructor(private readonly pg: PgService) {}

  async ensureTable(): Promise<void> {
    await this.pg.query(
      `CREATE TABLE IF NOT EXISTS linkeon_events (
         uid        UUID PRIMARY KEY,
         user_id    TEXT NOT NULL,
         event      JSONB NOT NULL,
         tz         TEXT NOT NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await this.pg.query(`CREATE INDEX IF NOT EXISTS linkeon_events_user ON linkeon_events(user_id)`);
  }

  async create(userId: string, event: ProposedEvent, tz: string, uid: string): Promise<void> {
    const r = await this.pg.query(
      `INSERT INTO linkeon_events (uid, user_id, event, tz) VALUES ($1,$2,$3::jsonb,$4)
       ON CONFLICT (uid) DO UPDATE SET event = EXCLUDED.event, tz = EXCLUDED.tz
         WHERE linkeon_events.user_id = EXCLUDED.user_id`,
      [uid, userId, JSON.stringify(event), tz],
    );
    if (!r.rowCount) throw new Error('встреча с таким uid принадлежит другому');
  }

  /** Встречи, идущие в [from, to). */
  async list(userId: string, from: Date, to: Date): Promise<CalEvent[]> {
    const rows = (await this.pg.query(`SELECT uid, event, tz FROM linkeon_events WHERE user_id=$1`, [userId])).rows as
      { uid: string; event: ProposedEvent; tz: string }[];
    const out: CalEvent[] = [];
    for (const { uid, event, tz } of rows) {
      const ms = (event.durationMin ?? 60) * 60_000;
      for (const at of startsIn(event, tz, new Date(from.getTime() - ms), to)) {
        const start = localToInstant(at, tz);
        // Негодное время (NaN) — тоже мимо: одна битая запись не должна прятать остальные.
        if (!(start < to && start.getTime() + ms > from.getTime())) continue;
        out.push({
          at: start.toISOString(), end: new Date(start.getTime() + ms).toISOString(), title: event.title, source: 'linkeon', uid,
          ...(event.note ? { description: event.note } : {}),
        });
      }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }

  async remove(userId: string, uid: string): Promise<boolean> {
    if (!UUID.test(uid)) return false;
    const r = await this.pg.query(`DELETE FROM linkeon_events WHERE user_id=$1 AND uid=$2`, [userId, uid]);
    return (r.rowCount ?? 0) > 0;
  }
}

/** Начала вхождений: серия — сразу от окна (она бесконечна), остальное — разворотом. */
function startsIn(event: ProposedEvent, tz: string, from: Date, to: Date): string[] {
  if (!event.recurrence || !event.datetime || event.dates?.length) return expandOccurrences(event);
  const out: string[] = [];
  let at = nextOccurrence(event.datetime, event.recurrence, instantToLocal(from, tz));
  while (at && localToInstant(at, tz) < to && out.length < MAX_IN_WINDOW) {
    out.push(at);
    at = nextOccurrence(event.datetime, event.recurrence, at);
  }
  return out;
}
