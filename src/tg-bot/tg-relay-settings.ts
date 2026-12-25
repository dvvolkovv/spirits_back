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

/**
 * tg_bot_settings: переключатель и разовые отметки. Откат — UPDATE без
 * выката; кэш 30 секунд, чтобы не читать базу на каждое сообщение группы.
 * Сбой чтения режима — последнее удачно прочитанное значение (миг сбоя базы
 * не переключает путь хода туда-обратно), а если удачного не было — off:
 * старый путь работает всегда.
 */
@Injectable()
export class TgRelaySettings {
  private readonly logger = new Logger(TgRelaySettings.name);
  private cached: { mode: TgRelayMode; at: number; ttl: number } | null = null;
  private lastGood: TgRelayMode | null = null;
  /** Незнакомые значения, о которых уже предупредили: одно предупреждение на значение. */
  private readonly warnedValues = new Set<string>();

  constructor(private readonly pg: PgService) {}

  async mode(): Promise<TgRelayMode> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.cached.ttl) return this.cached.mode;
    let mode: TgRelayMode;
    try {
      const r = await this.pg.query(`SELECT value FROM tg_bot_settings WHERE key = 'relay_mode'`);
      mode = r.rows.length ? this.parseMode(r.rows[0].value) : 'off';
      this.lastGood = mode;
      this.cached = { mode, at: now, ttl: MODE_CACHE_MS };
    } catch (e: any) {
      mode = this.lastGood ?? 'off';
      this.logger.warn(`relay_mode не прочитан — ${this.lastGood ? `прежний ${mode}` : 'старый путь'}: ${e?.message}`);
      this.cached = { mode, at: now, ttl: MODE_FAIL_CACHE_MS };
    }
    return mode;
  }

  /** Незнакомое значение — off: опечатка в UPDATE не включает релей никому. */
  private parseMode(v: unknown): TgRelayMode {
    if (typeof v === 'string' && (TG_RELAY_MODES as readonly string[]).includes(v)) return v as TgRelayMode;
    const shown = typeof v === 'string' ? v : JSON.stringify(v);
    if (!this.warnedValues.has(shown)) {
      this.warnedValues.add(shown);
      this.logger.warn(`relay_mode: незнакомое значение ${shown} — off`);
    }
    return 'off';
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
