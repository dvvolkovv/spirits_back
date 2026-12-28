import { Injectable, Logger } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';

/** Режим хода Telegram через релей (спека 2026-12-25-tg-bot-via-relay, раздел 6). */
export type TgRelayMode = 'off' | 'owner' | 'on';
export const TG_RELAY_MODES: readonly TgRelayMode[] = ['off', 'owner', 'on'];

/**
 * Путь хода. owner — через релей только ходы с личными инструментами
 * (владелец в личке и в своей группе без посторонних); остальное — по-старому.
 */
export function relayRouteFor(mode: TgRelayMode, personal: boolean): 'relay' | 'legacy' {
  if (mode === 'on') return 'relay';
  if (mode === 'owner' && personal) return 'relay';
  return 'legacy';
}

const MODE_CACHE_MS = 30_000;
/** Сбой чтения кэшируется коротко: база ожила — режим вернётся за секунды. */
const MODE_FAIL_CACHE_MS = 5_000;

/** Карточки событий и напоминания в Telegram (спека 2026-12-28-tg-bot-calendar-reminders, раздел 7). */
export type TgCalendarMode = 'off' | 'on';
const TG_CALENDAR_MODES: readonly TgCalendarMode[] = ['off', 'on'];

interface ModeCell { cached: { value: string; at: number; ttl: number } | null; lastGood: string | null }

/**
 * tg_bot_settings: переключатели и разовые отметки. Откат — UPDATE без
 * выката; кэш 30 секунд, чтобы не читать базу на каждое сообщение группы.
 * Сбой чтения режима — последнее удачно прочитанное значение (миг сбоя базы
 * не переключает путь хода туда-обратно), а если удачного не было — off:
 * старый путь работает всегда.
 */
@Injectable()
export class TgRelaySettings {
  private readonly logger = new Logger(TgRelaySettings.name);
  private readonly cells = new Map<string, ModeCell>();
  /** Незнакомые значения, о которых уже предупредили: одно предупреждение на значение. */
  private readonly warnedValues = new Set<string>();

  constructor(private readonly pg: PgService) {}

  mode(): Promise<TgRelayMode> {
    return this.readMode('relay_mode', TG_RELAY_MODES);
  }

  calendarMode(): Promise<TgCalendarMode> {
    return this.readMode('tg_calendar_mode', TG_CALENDAR_MODES);
  }

  private async readMode<T extends string>(key: string, allowed: readonly T[]): Promise<T> {
    const off = allowed[0];
    const now = Date.now();
    const cell = this.cells.get(key) ?? { cached: null, lastGood: null };
    this.cells.set(key, cell);
    if (cell.cached && now - cell.cached.at < cell.cached.ttl) return cell.cached.value as T;
    let value: T;
    try {
      const r = await this.pg.query(`SELECT value FROM tg_bot_settings WHERE key = $1`, [key]);
      value = r.rows.length ? this.parseMode(key, r.rows[0].value, allowed) : off;
      cell.lastGood = value;
      cell.cached = { value, at: now, ttl: MODE_CACHE_MS };
    } catch (e: any) {
      value = (cell.lastGood as T | null) ?? off;
      this.logger.warn(`${key} не прочитан — ${cell.lastGood ? `прежний ${value}` : off}: ${e?.message}`);
      cell.cached = { value, at: now, ttl: MODE_FAIL_CACHE_MS };
    }
    return value;
  }

  /** Незнакомое значение — off: опечатка в UPDATE ничего никому не включает. */
  private parseMode<T extends string>(key: string, v: unknown, allowed: readonly T[]): T {
    if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
    const shown = typeof v === 'string' ? v : JSON.stringify(v);
    if (!this.warnedValues.has(`${key}:${shown}`)) {
      this.warnedValues.add(`${key}:${shown}`);
      this.logger.warn(`${key}: незнакомое значение ${shown} — ${allowed[0]}`);
    }
    return allowed[0];
  }

  async getJson<T = any>(key: string): Promise<T | null> {
    const r = await this.pg.query(`SELECT value FROM tg_bot_settings WHERE key = $1`, [key]);
    return (r.rows[0]?.value ?? null) as T | null;
  }

  async setJson(key: string, value: unknown): Promise<void> {
    await this.pg.query(
      `INSERT INTO tg_bot_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  /** Атомарно занять ключ: true — занял этот вызов, false — ключ уже был. */
  async claim(key: string, value: unknown): Promise<boolean> {
    const r = await this.pg.query(
      `INSERT INTO tg_bot_settings (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO NOTHING RETURNING key`,
      [key, JSON.stringify(value)],
    );
    return r.rows.length > 0;
  }
}
