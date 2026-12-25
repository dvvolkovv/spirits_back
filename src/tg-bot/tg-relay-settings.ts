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

/**
 * tg_bot_settings: переключатель и разовые отметки. Откат — UPDATE без
 * выката; кэш 30 секунд, чтобы не читать базу на каждое сообщение группы.
 * Сбой чтения режима — off: старый путь работает всегда.
 */
@Injectable()
export class TgRelaySettings {
  private readonly logger = new Logger(TgRelaySettings.name);
  private cached: { mode: TgRelayMode; at: number } | null = null;

  constructor(private readonly pg: PgService) {}

  async mode(): Promise<TgRelayMode> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < MODE_CACHE_MS) return this.cached.mode;
    let mode: TgRelayMode = 'off';
    try {
      const r = await this.pg.query(`SELECT value FROM tg_bot_settings WHERE key = 'relay_mode'`);
      const v = r.rows[0]?.value;
      if (typeof v === 'string' && (TG_RELAY_MODES as readonly string[]).includes(v)) mode = v as TgRelayMode;
    } catch (e: any) {
      this.logger.warn(`relay_mode не прочитан — старый путь: ${e?.message}`);
    }
    this.cached = { mode, at: now };
    return mode;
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
