import { Injectable, Logger } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';
import { instantToLocal, localToInstant } from '../common/timezone';
import { EVENT_REMINDER_MIN, StoredRecord } from './calendar.types';
import { nextOccurrence, Recurrence } from './recurrence';
import { stableUuid } from './stable-id';

/** Одно напоминание: строка живёт от подтверждения карточки до последнего вхождения. */
export interface Reminder {
  id: string;
  userId: string;
  title: string;
  source: StoredRecord['source'];
  /** Дело или встреча, о которых напоминаем. */
  refUid: string | null;
  /** Местное время первого вхождения: от него считается повтор. */
  anchor: string;
  recurrence: Recurrence | null;
  tz: string;
  /** За сколько минут до начала: у встречи — EVENT_REMINDER_MIN. */
  leadMin: number;
  /** Местное время вхождения, о котором речь (день — ключ отметки «сделано»). */
  occurrence: string;
  /** Когда должно прийти. Повторные попытки двигают next_at, а не его. */
  dueAt: Date;
  attempts: number;
  /**
   * Отдельная строка на один день: «Через час» или перенос дня рутины. Приходит один раз, даже
   * если дело повторяется: recurrence при ней говорит, что отмечать надо день, а не всё дело.
   */
  snoozed: boolean;
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const BATCH = 20;
/** Дольше этого отправка не идёт: процесс упал посреди неё. */
const STUCK_MS = 10 * 60_000;

const toReminder = (r: any): Reminder => ({
  id: r.id, userId: r.user_id, title: r.title, source: r.source, refUid: r.ref_uid, anchor: r.anchor, recurrence: r.recurrence,
  tz: r.tz, leadMin: r.lead_min, occurrence: r.occurrence, dueAt: r.due_at, attempts: r.attempts, snoozed: r.snoozed,
});

/** Момент напоминания: за leadMin до начала, а если это уже прошло — в само начало. null — начало прошло. */
function fireAt(occurrence: string, tz: string, leadMin: number, now: Date): Date | null {
  const start = localToInstant(occurrence, tz);
  if (!(start > now)) return null;
  const early = new Date(start.getTime() - leadMin * 60_000);
  return early > now ? early : start;
}

/** Ближайшее вхождение повтора, о котором ещё можно напомнить. */
function upcoming(anchor: string, r: Recurrence, after: string, tz: string, leadMin: number, now: Date): { occurrence: string; due: Date } | null {
  let occurrence = nextOccurrence(anchor, r, after);
  // Больше одного шага — только в ночь перевода часов: местный час повторился, и вхождение позади.
  for (let i = 0; occurrence && i < 3; i++) {
    const due = fireAt(occurrence, tz, leadMin, now);
    if (due) return { occurrence, due };
    occurrence = nextOccurrence(anchor, r, occurrence);
  }
  return null;
}

/**
 * Напоминания в назначенный час. До 28.12.2026 их не было нигде: «напомни завтра в 9»
 * сохраняло дело, а на срок дела никто не смотрел.
 *
 * Отправку ведёт ReminderDispatchService (tg-bot); здесь — только строки и их сроки.
 */
@Injectable()
export class RemindersService {
  private readonly logger = new Logger(RemindersService.name);
  constructor(private readonly pg: PgService) {}

  async ensureTable(): Promise<void> {
    await this.pg.query(
      `CREATE TABLE IF NOT EXISTS reminders (
         id            UUID PRIMARY KEY,
         user_id       TEXT NOT NULL,
         title         TEXT NOT NULL,
         source        TEXT NOT NULL,
         ref_uid       TEXT,
         anchor        TEXT NOT NULL,
         recurrence    JSONB,
         tz            TEXT NOT NULL,
         lead_min      INT NOT NULL DEFAULT 0,
         occurrence    TEXT NOT NULL,
         due_at        TIMESTAMPTZ NOT NULL,
         next_at       TIMESTAMPTZ NOT NULL,
         status        TEXT NOT NULL DEFAULT 'pending',
         snoozed       BOOLEAN NOT NULL DEFAULT false,
         attempts      INT NOT NULL DEFAULT 0,
         claimed_at    TIMESTAMPTZ,
         sent_at       TIMESTAMPTZ,
         tg_chat_id    BIGINT,
         tg_message_id BIGINT,
         created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await this.pg.query(`CREATE INDEX IF NOT EXISTS reminders_due ON reminders(next_at) WHERE status = 'pending'`);
    await this.pg.query(`CREATE INDEX IF NOT EXISTS reminders_user ON reminders(user_id)`);
  }

  /**
   * Завести напоминания по записанному предложению; ответ — сколько заведено. Без часа и о
   * прошедшем не напоминаем. id выводится из предложения: повтор после сбоя правит ту же строку.
   */
  async scheduleStored(userId: string, proposalId: string, stored: StoredRecord[], tz: string, now: Date = new Date()): Promise<number> {
    let n = 0;
    for (const rec of stored) {
      const { title, datetime: anchor, recurrence } = rec.event;
      if (!anchor?.includes('T')) continue;
      const leadMin = rec.source === 'linkeon_event' ? EVENT_REMINDER_MIN : 0;
      const next = recurrence
        ? upcoming(anchor, recurrence, instantToLocal(now, tz), tz, leadMin, now)
        : { occurrence: anchor, due: fireAt(anchor, tz, leadMin, now) };
      if (!next?.due) continue;
      // Ключ — дата только там, где записей несколько: у одиночной время могли поправить.
      const key = stored.length > 1 ? anchor : '';
      await this.insert({
        id: stableUuid(proposalId, 'reminder', key), userId, title, source: rec.source, refUid: rec.uid ?? null,
        anchor, recurrence: recurrence ?? null, tz, leadMin, occurrence: next.occurrence, dueAt: next.due, snoozed: false,
      });
      n++;
    }
    return n;
  }

  private async insert(r: Omit<Reminder, 'attempts'>, onConflict: 'update' | 'keep' = 'update', status: 'pending' | 'done' = 'pending'): Promise<void> {
    await this.pg.query(
      `INSERT INTO reminders (id, user_id, title, source, ref_uid, anchor, recurrence, tz, lead_min, occurrence, due_at, next_at, snoozed, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$11,$12,$13)
       ON CONFLICT (id) DO ${onConflict === 'keep' ? 'NOTHING' : `UPDATE SET title=EXCLUDED.title, source=EXCLUDED.source,
              ref_uid=EXCLUDED.ref_uid, anchor=EXCLUDED.anchor, recurrence=EXCLUDED.recurrence, tz=EXCLUDED.tz, lead_min=EXCLUDED.lead_min,
              occurrence=EXCLUDED.occurrence, due_at=EXCLUDED.due_at, next_at=EXCLUDED.next_at, status=EXCLUDED.status, attempts=0
        WHERE reminders.user_id = EXCLUDED.user_id`}`,
      [r.id, r.userId, r.title, r.source, r.refUid, r.anchor, r.recurrence ? JSON.stringify(r.recurrence) : null, r.tz, r.leadMin, r.occurrence, r.dueAt, r.snoozed, status],
    );
  }

  /** Наступившие: один UPDATE, поэтому два процесса одно напоминание не возьмут. */
  async claimDue(now: Date = new Date(), limit = BATCH): Promise<Reminder[]> {
    const r = await this.pg.query(
      `UPDATE reminders SET status = 'sending', claimed_at = $1, attempts = attempts + 1
        WHERE id IN (
          SELECT r.id FROM reminders r
            JOIN user_id u ON u.internal_id = r.user_id AND u.state = 'active'
           WHERE r.status = 'pending' AND r.next_at <= $1
           ORDER BY r.next_at LIMIT $2 FOR UPDATE OF r SKIP LOCKED)
        RETURNING *`,
      [now, limit],
    );
    return r.rows.map(toReminder);
  }

  /**
   * С вхождением покончено (ушло, не нужно или исход неизвестен): дальше — следующее либо конец.
   * waiting — оно ещё не наступило, а уже не нужно.
   */
  async advance(r: Reminder, o: { now?: Date; sent?: boolean; chatId?: number; messageId?: number; waiting?: boolean } = {}): Promise<void> {
    const now = o.now ?? new Date();
    const local = instantToLocal(now, r.tz);
    const next = r.recurrence && !r.snoozed
      ? upcoming(r.anchor, r.recurrence, local > r.occurrence ? local : r.occurrence, r.tz, r.leadMin, now)
      : null;
    await this.pg.query(
      `UPDATE reminders
          SET status = $2, occurrence = COALESCE($3, occurrence), due_at = COALESCE($4, due_at), next_at = COALESCE($4, next_at),
              attempts = 0, sent_at = COALESCE($5, sent_at), tg_chat_id = COALESCE($6, tg_chat_id), tg_message_id = COALESCE($7, tg_message_id)
        WHERE id = $1 AND occurrence = $8 AND status = ANY($9)`,
      [
        r.id, next ? 'pending' : 'done', next?.occurrence ?? null, next?.due ?? null, o.sent ? now : null, o.chatId ?? null, o.messageId ?? null,
        r.occurrence, o.waiting ? ['pending', 'sending'] : ['sending'],
      ],
    );
  }

  /** Telegram точно не принял — попробуем позже; назначенный момент прежний. spent=false — до отправки не дошло. */
  async retry(r: Reminder, at: Date, spent = true): Promise<void> {
    await this.pg.query(
      `UPDATE reminders SET status = 'pending', next_at = $2, attempts = attempts - $3::int WHERE id = $1 AND status = 'sending'`,
      [r.id, at, spent ? 0 : 1],
    );
  }

  /** При отправке узнали, что срок другой: разовое ждёт его, день рутины уходит в отдельную строку. */
  async postpone(r: Reminder, due: Date, now: Date = new Date()): Promise<void> {
    if (r.recurrence) {
      // О переносе знали — строка уже есть, а то и пришла: 'keep' второй раз о том же не скажет.
      await this.insertDay(r, r.occurrence.slice(0, 10), 'moved', due, 'keep');
      return this.advance(r, { now });
    }
    await this.pg.query(
      `UPDATE reminders SET status = 'pending', attempts = 0, due_at = $2, next_at = $2, occurrence = $3, anchor = $3
        WHERE id = $1 AND status = 'sending'`,
      [r.id, due, instantToLocal(due, r.tz)],
    );
  }

  /** Отдельная строка на один день: серию она не сдвигает. */
  private async insertDay(
    r: Reminder, day: string, why: 'snooze' | 'moved', dueAt: Date, onConflict: 'update' | 'keep', status?: 'pending' | 'done',
  ): Promise<string> {
    const id = stableUuid(r.id, why, day);
    const occurrence = `${day}T${r.occurrence.slice(11)}`;
    await this.insert({ ...r, id, anchor: occurrence, leadMin: 0, occurrence, dueAt, snoozed: true }, onConflict, status);
    return id;
  }

  /** Процесс упал посреди отправки: ушло ли — неизвестно, а два одинаковых хуже одного пропущенного. */
  async releaseStuck(now: Date = new Date()): Promise<number> {
    const r = await this.pg.query(
      `UPDATE reminders SET claimed_at = $1 WHERE status = 'sending' AND claimed_at < $2 RETURNING *`,
      [now, new Date(now.getTime() - STUCK_MS)],
    );
    for (const row of r.rows) await this.advance(toReminder(row), { now });
    if (r.rows.length) this.logger.warn(`напоминаний с неизвестным исходом: ${r.rows.length}`);
    return r.rows.length;
  }

  /** «Через час»: отдельная строка. Два нажатия — одна; ответ — когда придёт. */
  async snooze(r: Reminder, day: string, minutes: number, now: Date = new Date()): Promise<Date> {
    const id = await this.insertDay(r, day, 'snooze', new Date(now.getTime() + minutes * 60_000), 'keep');
    const row = await this.pg.query(`SELECT due_at FROM reminders WHERE id = $1`, [id]);
    return row.rows[0].due_at;
  }

  /**
   * Дело перенесли в кабинете; occurrenceDate — один день рутины. Берём и строку, которая сейчас
   * уходит: advance и retry её после этого не тронут — они ждут 'sending'.
   */
  async moved(userId: string, refUid: string, due: Date, occurrenceDate?: string, now: Date = new Date()): Promise<void> {
    if (Number.isNaN(due.getTime())) return;
    const status = due > now ? 'pending' : 'done';
    // «Через час» отсчитывалось от прежнего срока.
    await this.pg.query(
      `UPDATE reminders SET status = 'cancelled'
        WHERE user_id = $1 AND ref_uid = $2 AND snoozed AND status = 'pending' AND ($3::text IS NULL OR left(occurrence, 10) = $3)`,
      [userId, refUid, occurrenceDate ?? null],
    );
    const rows = await this.pg.query(
      `SELECT * FROM reminders
        WHERE user_id = $1 AND ref_uid = $2 AND NOT snoozed AND status <> 'cancelled' AND (recurrence IS NOT NULL) = $3`,
      [userId, refUid, !!occurrenceDate],
    );
    for (const row of rows.rows) {
      const r = toReminder(row);
      if (occurrenceDate) {
        await this.insertDay(r, occurrenceDate, 'moved', due, 'update', status);
        if (r.occurrence.slice(0, 10) === occurrenceDate) await this.advance(r, { now, waiting: true });
        continue;
      }
      await this.pg.query(
        `UPDATE reminders SET anchor = $2, occurrence = $2, due_at = $3, next_at = $3, attempts = 0, status = $4 WHERE id = $1 AND status <> 'cancelled'`,
        [r.id, instantToLocal(due, r.tz), due, status],
      );
    }
  }

  async cancelByRef(userId: string, refUid: string): Promise<void> {
    await this.pg.query(
      `UPDATE reminders SET status = 'cancelled' WHERE user_id = $1 AND ref_uid = $2 AND status IN ('pending','sending')`,
      [userId, refUid],
    );
  }

  /** Что ещё придёт, ближайшие сверху. */
  async listPending(userId: string, limit = 50): Promise<Reminder[]> {
    const r = await this.pg.query(`SELECT * FROM reminders WHERE user_id = $1 AND status = 'pending' ORDER BY next_at LIMIT $2`, [userId, limit]);
    return r.rows.map(toReminder);
  }

  /**
   * Больше не напоминать — у повтора обо всех следующих разах, вместе с его «через час» и
   * перенесёнными днями. null — снимать нечего.
   */
  async cancel(userId: string, id: string): Promise<Reminder | null> {
    if (!UUID.test(id)) return null;
    const r = await this.pg.query(
      `UPDATE reminders SET status = 'cancelled'
        WHERE user_id = $1 AND status IN ('pending','sending')
          AND (id = $2 OR snoozed AND ref_uid = (SELECT ref_uid FROM reminders WHERE user_id = $1 AND id = $2 AND NOT snoozed))
        RETURNING *`,
      [userId, id],
    );
    const row = r.rows.find((x: any) => x.id === id) ?? r.rows[0];
    return row ? toReminder(row) : null;
  }

  async get(id: string): Promise<Reminder | null> {
    if (!UUID.test(id)) return null;
    const r = await this.pg.query(`SELECT * FROM reminders WHERE id = $1`, [id]);
    return r.rows[0] ? toReminder(r.rows[0]) : null;
  }

  /** Есть ли куда напомнить: пуш или личка Telegram (если напоминания в ней включены). Не узнали — считаем, что есть. */
  async hasChannel(userId: string): Promise<boolean> {
    try {
      const r = await this.pg.query(
        `SELECT EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = $1)
             OR (EXISTS (SELECT 1 FROM tg_user_identities WHERE linkeon_user_id = $1)
                 AND EXISTS (SELECT 1 FROM tg_bot_settings WHERE key = 'tg_calendar_mode' AND value = '"on"'::jsonb)) AS ok`,
        [userId],
      );
      return r.rows[0]?.ok !== false;
    } catch (e: any) {
      this.logger.warn(`куда напоминать, не узнали: ${e?.message}`);
      return true;
    }
  }
}
