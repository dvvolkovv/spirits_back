import { Injectable, Logger } from '@nestjs/common';
import { DEFAULT_TZ, isValidTz } from '../timezone';
import { PgService } from './pg.service';

/**
 * Часовой пояс человека — profile_data.timezone (IANA), рядом с языком. Пишут
 * его браузер (один раз, если пусто) и ассистент (человек назвал город).
 */
@Injectable()
export class TimezoneService {
  private readonly logger = new Logger(TimezoneService.name);
  constructor(private readonly pg: PgService) {}

  /** Пояс человека. known: false — не знаем: считаем по прежнему поясу продукта, инструмент спросит. */
  async forUser(userId: string): Promise<{ tz: string; known: boolean }> {
    try {
      const r = await this.pg.query(
        `SELECT profile_data->>'timezone' AS tz FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`, [userId]);
      const tz = r.rows[0]?.tz;
      if (isValidTz(tz)) return { tz, known: true };
    } catch (e: any) { this.logger.warn(`пояс не прочитан: ${e?.message}`); }
    return { tz: DEFAULT_TZ, known: false };
  }

  async set(userId: string, tz: string): Promise<boolean> {
    if (!isValidTz(tz)) return false;
    const r = await this.pg.query(
      `UPDATE ai_profiles_consolidated
          SET profile_data = jsonb_set(COALESCE(profile_data, '{}'::jsonb), '{timezone}', to_jsonb($2::text))
        WHERE user_id = $1`, [userId, tz]);
    return (r.rowCount ?? 0) > 0;
  }
}
