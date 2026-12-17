import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';
import { SecretsService } from '../products/secrets.service';

/** Ключи рекламного кабинета пользователя (OAuth client_credentials VK Ads). */
export type VkAdsCreds = { clientId: string; clientSecret: string };

/**
 * Причина отказа проверки — закрытый код, а не текст. Свободная строка была бы
 * щелью: String(err) / JSON.stringify(err) от HTTP-клиента несёт тело запроса, а
 * client_secret у VK Ads уходит именно в теле OAuth-запроса; такой текст осел бы
 * в last_error и ушёл человеку через statusFor.
 */
export type VkAdsFailureReason = 'bad_key' | 'no_rights' | 'unavailable';

const FAILURE_REASONS: readonly string[] = ['bad_key', 'no_rights', 'unavailable'];

export type VkAdsStatus = {
  connected: boolean;
  cabinetName: string | null;
  checkedAt: string | null;
  lastReason: VkAdsFailureReason | null;
};

/**
 * Коробку с ключами не удалось расшифровать (ротация PRODUCT_SECRETS_KEY, порча
 * строки). Отдельный тип, чтобы отличать это от сбоя базы или VK: помочь тут может
 * только повторное подключение. Текст исходной ошибки не сохраняем: ему нечего
 * делать в журнале, а ключей в нём нет, но и пользы нет.
 */
export class VkAdsDecryptError extends Error {
  constructor() {
    super('vk-ads: не удалось расшифровать сохранённые ключи');
    this.name = 'VkAdsDecryptError';
  }
}

/**
 * Подключённый рекламный кабинет пользователя: ключи лежат только шифртекстом.
 *
 * AAD = `vk-ads:<userId>`, а не голый userId: ключ шифрования (PRODUCT_SECRETS_KEY)
 * общий с секретами продуктов, и без префикса домены «продукт» и «кабинет»
 * пересекались бы при совпадении строк. Привязка к userId — от нашего же
 * промаха: ошибочный WHERE, подтянувший чужую коробку, обязан упасть, а не
 * отдать чужие ключи.
 *
 * Ключи наружу не уходят нигде, кроме credsFor: ни в статус, ни в тексты ошибок
 * (ошибка расшифровки заменяется на VkAdsDecryptError без исходного текста);
 * причина отказа — закрытый код VkAdsFailureReason.
 */
@Injectable()
export class VkAdsAccountService {
  constructor(
    private readonly pg: PgService,
    private readonly secrets: SecretsService,
  ) {}

  private aad(userId: string): string {
    return `vk-ads:${userId}`;
  }

  async migrate(): Promise<void> {
    // .sql в dist не копируется (nest-cli.json) — второй путь ведёт в src:
    // после сборки сервис лежит в dist/vk-ads-user, и «..» ровно два.
    const candidates = [
      path.join(__dirname, 'migrations', '001_vk_ads_accounts.sql'),
      path.join(__dirname, '..', '..', 'src', 'vk-ads-user', 'migrations', '001_vk_ads_accounts.sql'),
    ];
    const migrationPath = candidates.find((c) => fs.existsSync(c));
    if (!migrationPath) throw new Error('vk-ads-accounts migration 001 not found');
    await this.pg.query(fs.readFileSync(migrationPath, 'utf8'));
  }

  async save(userId: string, creds: VkAdsCreds, cabinetName: string | null): Promise<void> {
    const box = this.secrets.encrypt(
      { clientId: creds.clientId, clientSecret: creds.clientSecret },
      this.aad(userId),
    );
    // Новые ключи — новая история проверки: старая ошибка к ним не относится.
    // Цифры и названия кампаний прежнего кабинета стираются тем же запросом, что и
    // запись ключей: человек мог подключить ДРУГОЙ кабинет поверх первого, и без
    // этого до 30 дней видел бы сумму двух кабинетов (завышенный расход). Один
    // запрос — атомарно, как и в forget(). Следующая выгрузка наполнит новый кабинет.
    await this.pg.query(
      `WITH s AS (DELETE FROM vk_user_ads_stats WHERE user_id = $1),
            m AS (DELETE FROM vk_user_ads_meta WHERE user_id = $1)
       INSERT INTO vk_ads_accounts (user_id, secrets_encrypted, cabinet_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE
         SET secrets_encrypted = EXCLUDED.secrets_encrypted,
             cabinet_name = EXCLUDED.cabinet_name,
             checked_at = NULL,
             last_error = NULL,
             updated_at = now()`,
      [userId, box, cabinetName],
    );
  }

  async credsFor(userId: string): Promise<VkAdsCreds | null> {
    const { rows } = await this.pg.query(
      'SELECT secrets_encrypted FROM vk_ads_accounts WHERE user_id = $1',
      [userId],
    );
    if (!rows[0]) return null;
    let s: any;
    try {
      s = this.secrets.decrypt(rows[0].secrets_encrypted, this.aad(userId));
    } catch {
      throw new VkAdsDecryptError();
    }
    return { clientId: s.clientId, clientSecret: s.clientSecret };
  }

  async statusFor(userId: string): Promise<VkAdsStatus> {
    // Выбираем только безопасные колонки: secrets_encrypted сюда не попадает.
    const { rows } = await this.pg.query(
      'SELECT cabinet_name, checked_at, last_error FROM vk_ads_accounts WHERE user_id = $1',
      [userId],
    );
    const r = rows[0];
    if (!r) return { connected: false, cabinetName: null, checkedAt: null, lastReason: null };
    return {
      connected: true,
      cabinetName: r.cabinet_name ?? null,
      checkedAt: r.checked_at ? new Date(r.checked_at).toISOString() : null,
      lastReason: FAILURE_REASONS.includes(r.last_error) ? r.last_error : null,
    };
  }

  /**
   * Зовут и контроллер подключения, и часовой тик: оба вправе прийти после
   * forget, поэтому голый UPDATE — нет строки, нет и эффекта, без ошибки.
   */
  async markChecked(userId: string, ok: boolean, reason: VkAdsFailureReason | null): Promise<void> {
    // Типы стираются в рантайме: вызов из JS или через any не должен протащить
    // текст — неизвестное значение сводим к 'unavailable', а не пишем как есть.
    const err = ok || !reason ? null : FAILURE_REASONS.includes(reason) ? reason : 'unavailable';
    await this.pg.query(
      `UPDATE vk_ads_accounts SET checked_at = now(), last_error = $2, updated_at = now()
       WHERE user_id = $1`,
      [userId, err],
    );
  }

  /**
   * Отключение кабинета стирает всё, что мы о нём знаем: ключи, цифры и названия
   * кампаний. Раньше уходили только ключи — сводка после отключения продолжала
   * отдавать чужие по смыслу данные, а названия кампаний не убирал никто.
   * Один запрос с CTE — атомарно: не бывает «ключи ушли, цифры остались».
   * Таблицы статистики создаёт миграция 002 (модуль гонит обе при старте).
   * vk_ads_stats — чужой контур, не трогаем.
   */
  async forget(userId: string): Promise<void> {
    await this.pg.query(
      `WITH s AS (DELETE FROM vk_user_ads_stats WHERE user_id = $1),
            m AS (DELETE FROM vk_user_ads_meta WHERE user_id = $1)
       DELETE FROM vk_ads_accounts WHERE user_id = $1`,
      [userId],
    );
  }

  async connectedUserIds(): Promise<string[]> {
    const { rows } = await this.pg.query(
      'SELECT user_id FROM vk_ads_accounts ORDER BY created_at, user_id',
    );
    return rows.map((r: any) => r.user_id);
  }
}
