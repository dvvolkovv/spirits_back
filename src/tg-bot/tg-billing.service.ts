import { Injectable, Logger, Optional } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';
import { TgGrammyClient } from './tg-grammy.client';
import { RedisService } from '../common/services/redis.service';
import { escapeHtml } from './tg-html';
import { tgText, formatTgNumber, ownerTgLanguage } from './tg-i18n';
import { CASH_TOKENS_PER_USD, SEAT_TOKENS_PER_USD } from '../common/billing-rates';
import * as telegramAlert from '../common/telegram-alert';

/**
 * Отказ Telegram: 4xx, кроме 429, — «бот заблокирован», «не начинал диалог»,
 * «чат не найден». За сутки он не пройдёт, повторять бессмысленно. Сеть и 429 —
 * временно.
 */
function isTelegramRefusal(e: any): boolean {
  const code = e?.error_code;
  return typeof code === 'number' && code >= 400 && code < 500 && code !== 429;
}

@Injectable()
export class TgBillingService {
  private readonly logger = new Logger(TgBillingService.name);

  /**
   * Порог алерта на дорогой ход бота, в СПИСАННЫХ токенах. Тот же смысл и тот
   * же дефолт, что у EXPENSIVE_TURN_ALERT_TOKENS в вебе.
   *
   * Был в долларах себестоимости — и будил на ходах, которые для агентного бота
   * норма (договор, финмодель, подборка тендеров — это $4–7). Токенный порог
   * поедет при смене курса, зато он про то же число, которое владелец видит в
   * своём балансе. Прежние TG_ALERT_USD / SDK_ALERT_USD больше не читаются.
   */
  private readonly EXPENSIVE_TURN_ALERT_TOKENS = Number(
    process.env.TG_ALERT_TOKENS || process.env.SDK_ALERT_TOKENS || 30_000,
  );

  constructor(
    private readonly pg: PgService,
    private readonly grammy: TgGrammyClient,
    @Optional() private readonly redis?: RedisService,
  ) {}

  /**
   * USD-стоимость → Linkeon-токены. Курс общий со всеми путями, которые едят
   * ёмкость подписки Claude (SDK-путь, Маша) — см. common/billing-rates.ts.
   * Раньше здесь было 100_000 против 1_200 в SDK-пути: один и тот же доллар
   * расхода списывался в 83 раза по-разному в зависимости от ассистента.
   */
  tokensFromUsd(usd: number): number {
    return Math.ceil(usd * SEAT_TOKENS_PER_USD);
  }

  /**
   * Стоимость хода в токенах, когда в нём есть и Claude, и озвучка OpenAI.
   *
   * Два курса, а не один на сумму долларов. Claude — подписка, там курс
   * нормирует дефицитную ёмкость (4500). Озвучка оплачивается OpenAI живыми
   * деньгами, и её надо возмещать по CASH_TOKENS_PER_USD.
   *
   * До 07.09.2026 обе величины складывались в один totalCostUsd и делились по
   * курсу подписки: доллар, отданный OpenAI, возвращался к нам примерно
   * девятью рублями из восьмидесяти. Суммы на озвучке небольшие (tts-1 стоит
   * $15 за миллион знаков), поэтому в отчётах это не бросалось в глаза — но
   * это ровно та же ошибка, что стоила нам голосовых звонков.
   */
  tokensForTurn(claudeUsd: number, cashUsd: number): number {
    return Math.ceil(claudeUsd * SEAT_TOKENS_PER_USD) + Math.ceil(cashUsd * CASH_TOKENS_PER_USD);
  }

  /**
   * Ход через релей (спека 2026-12-25-tg-bot-via-relay, раздел 4): стоимость
   * хода уже в токенах — ChatService.runChannelTurn считает её той же формулой,
   * что веб-ход (computeSdkCharge от turnCostUsd, курс SEAT_TOKENS_PER_USD).
   * Озвучка — как в tokensForTurn, по курсу живых денег. Отрицательное и NaN —
   * ноль с обеих сторон (deduct отдал бы NaN в consume_user_tokens) и
   * предупреждение: молчаливый ноль — недосписание, которого никто не заметит.
   * Ноль — законный исход (упавший ход), о нём не предупреждаем.
   */
  tokensForRelayTurn(turnTokens: number, cashUsd: number): number {
    return (
      this.relayChargePart('turnTokens', turnTokens) +
      Math.ceil(this.relayChargePart('cashUsd', cashUsd) * CASH_TOKENS_PER_USD)
    );
  }

  /** Слагаемое списания хода релея: turnTokens — округлённое вверх, cashUsd — как есть. */
  private relayChargePart(field: 'turnTokens' | 'cashUsd', v: number): number {
    if (Number.isFinite(v) && v >= 0) return field === 'turnTokens' ? Math.ceil(v) : v;
    this.logger.warn(`tokensForRelayTurn: ${field}=${v} — не число или отрицательное, беру 0`);
    return 0;
  }

  /**
   * Списание после уже отправленного ответа. Возвращает новый баланс.
   *
   * Раньше здесь стоял безусловный `tokens = tokens - $1` с комментарием
   * «атомарное списание» — атомарным он не был: читал и писал без блокировки
   * строки и без пола, поэтому уводил баланс в минус. consume_user_tokens
   * берёт строку под FOR UPDATE, списывает не больше остатка и пишет запись
   * в token_transactions.
   */
  async deduct(ownerUserId: string, tokens: number): Promise<number> {
    if (tokens <= 0) return await this.getBalance(ownerUserId);
    try {
      await this.pg.query(`SELECT consume_user_tokens($1, $2, $3)`, [ownerUserId, tokens, 'tg-bot']);
    } catch (e: any) {
      this.logger.warn(`consume_user_tokens недоступна (${e.message}) — списываю с полом`);
      // Запасной путь СО СТРОКОЙ В РЕЕСТРЕ. Раньше здесь стоял голый UPDATE:
      // баланс падал, а в token_transactions не появлялось ничего — то самое
      // расхождение, из-за которого «История» и прогноз расхода видят неполную
      // картину. Списанное берётся не из $1, а из разницы «до/после»: пол
      // GREATEST(0, …) может забрать меньше запрошенного, и записать в реестр
      // запрошенное значило бы соврать на величину недобора.
      //
      // Одним оператором — иначе обрыв между UPDATE и INSERT воспроизводит ту
      // же дыру. FOR UPDATE в `before` нужен, чтобы «до» и «после» читались
      // вокруг одного и того же состояния строки при параллельном писателе.
      await this.pg.query(
        `WITH before AS (
            SELECT COALESCE(tokens, 0) AS tokens FROM ai_profiles_consolidated
             WHERE user_id = $2 FOR UPDATE
         ), charged AS (
            UPDATE ai_profiles_consolidated
               SET tokens = GREATEST(0, COALESCE(tokens, 0) - $1), updated_at = now()
             WHERE user_id = $2
            RETURNING tokens AS balance_after
         )
         INSERT INTO token_transactions
                (user_id, transaction_type, amount, balance_after, description, metadata)
         SELECT $2, 'consumed', -(before.tokens - charged.balance_after), charged.balance_after,
                'tg-bot', jsonb_build_object('kind', 'tg_bot_fallback_deduct')
           FROM before, charged`,
        [tokens, ownerUserId],
      );
    }
    return await this.getBalance(ownerUserId);
  }

  async getBalance(ownerUserId: string): Promise<number> {
    const r = await this.pg.query(
      `SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`,
      [ownerUserId],
    );
    return Number(r.rows[0]?.tokens ?? 0);
  }

  /**
   * Алерт нам (не владельцу) на аномально дорогой ход. Владелец про списание
   * узнаёт из баланса, а вот мы про ход за 65k токенов раньше не узнавали
   * вообще: в вебе такой порог есть, в телеге его не было.
   *
   * fire-and-forget по смыслу — ответ уже отправлен и токены уже списаны,
   * поэтому упавший телеграм не должен превращаться в исключение выше по стеку.
   */
  async alertIfExpensiveTurn(
    cfg: { id: string; display_name: string; owner_user_id: string },
    costUsd: number,
    tokensCharged: number,
    balanceLeft: number,
  ): Promise<void> {
    if (!(tokensCharged >= this.EXPENSIVE_TURN_ALERT_TOKENS)) return;
    try {
      await telegramAlert.sendTelegramAlert(
        `💸 <b>Дорогой ход TG-бота</b>\n` +
        `Бот: <b>${escapeHtml(cfg.display_name)}</b> (<code>${cfg.id}</code>)\n` +
        `Владелец: <code>${cfg.owner_user_id}</code>\n` +
        `Стоимость: <b>$${costUsd.toFixed(2)}</b> → списано ${tokensCharged.toLocaleString('ru')} токенов\n` +
        `Остаток: ${balanceLeft.toLocaleString('ru')}`,
      );
    } catch (e: any) {
      this.logger.warn(`expensive-turn alert failed: ${e.message}`);
    }
  }

  /**
   * Алерт владельцу при низком балансе. Кулдаун 24ч (last_low_balance_dm_at).
   */
  async checkBalanceAlerts(configId: string, ownerUserId: string, ownerTgUserId: number | null): Promise<void> {
    if (!ownerTgUserId) return;
    const threshold = Number(process.env.TG_BOT_LOW_BALANCE_THRESHOLD ?? '1000');
    const balance = await this.getBalance(ownerUserId);
    if (balance <= 0) {
      await this.notifyOwnerZeroBalance(ownerUserId, ownerTgUserId);
      return;
    }
    if (balance < threshold && balance > 0) {
      // Слот на сутки занимаем одним UPDATE до отправки: проверка идёт в фоне,
      // уже после замка чата (inBackground в tg-bot.service), и два хода подряд
      // иначе прочли бы пустую отметку оба — владелец получил бы двойник.
      const slot = await this.pg.query(
        `UPDATE tg_bot_configs SET last_low_balance_dm_at = now()
          WHERE id = $1
            AND (last_low_balance_dm_at IS NULL OR last_low_balance_dm_at < now() - interval '24 hours')
          RETURNING id`,
        [configId],
      );
      if (!slot.rows[0]) return;
      try {
        const lang = await ownerTgLanguage(this.pg, ownerUserId);
        await this.grammy.sendMessage(
          ownerTgUserId,
          tgText(lang, 'low_balance', { balance: formatTgNumber(lang, balance) }),
        );
      } catch (e: any) {
        this.logger.warn(`low-balance DM failed: ${e?.message}`);
        // Отказ Telegram — слот держим до завтра; временный сбой — возвращаем,
        // чтобы повторить на следующем ходе.
        if (!isTelegramRefusal(e)) {
          await this.pg
            .query(`UPDATE tg_bot_configs SET last_low_balance_dm_at = NULL WHERE id = $1`, [configId])
            .catch((e2: any) => this.logger.warn(`low-balance DM slot not released: ${e2?.message}`));
        }
      }
    }
  }

  /**
   * Владельцу — один раз в сутки: токены закончились, боты молчат. Раньше при
   * нуле владелец не узнавал ничего: алерт выше шлётся только при 0 < баланс <
   * порога, а списание, упёршееся в ноль, его проскакивало. В группах «по
   * обращению» бот о нуле говорит лишь тому, кто его позвал. Отметка — на
   * владельца, а не на бота: у кого ботов несколько, получит одно сообщение.
   */
  async notifyOwnerZeroBalance(ownerUserId: string, ownerTgUserId: number | null): Promise<void> {
    if (!ownerTgUserId || !this.redis) return;
    const key = TgBillingService.zeroBalanceDmKey(ownerUserId);
    // Зовётся из хода бота: сбой Redis не должен его ронять. Без отметки не
    // шлём вовсе — иначе владелец получал бы сообщение на каждую реплику группы.
    let first: boolean;
    try {
      first = await this.redis.setNx(key, '1', 24 * 60 * 60 * 1000);
    } catch (e: any) {
      this.logger.warn(`zero-balance owner DM skipped, redis: ${e?.message}`);
      return;
    }
    if (!first) return;
    try {
      const lang = await ownerTgLanguage(this.pg, ownerUserId);
      await this.grammy.sendMessage(ownerTgUserId, tgText(lang, 'zero_balance_owner'));
    } catch (e: any) {
      this.logger.warn(`zero-balance owner DM failed: ${e?.message}`);
      // Отказ Telegram — отметку держим, иначе попытка на каждое сообщение
      // группы. Временный сбой — снимаем, чтобы повторить.
      if (!isTelegramRefusal(e)) {
        try {
          await this.redis.del(key);
        } catch (e2: any) {
          this.logger.warn(`zero-balance owner DM mark not cleared: ${e2?.message}`);
        }
      }
    }
  }

  /** Баланс снова есть — следующий ноль опять сообщит владельцу. */
  async clearOwnerZeroBalanceDm(ownerUserId: string): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.del(TgBillingService.zeroBalanceDmKey(ownerUserId));
    } catch (e: any) {
      // Не снялась — следующий ноль просто не сообщит (до суток). Ход важнее.
      this.logger.warn(`zero-balance owner DM mark not cleared: ${e?.message}`);
    }
  }

  private static zeroBalanceDmKey(ownerUserId: string): string {
    return `tg:zero-balance-dm:${ownerUserId}`;
  }

  /**
   * Уже ли мы уведомляли владельца о нулевом балансе в последние cooldownMs.
   * Раньше при первом срабатывании ставился флаг навсегда — после чего бот
   * молча игнорил ВСЕ следующие сообщения, выглядело как «бот завис».
   */
  async recentlyNotifiedZeroBalance(configId: string, cooldownMs: number): Promise<boolean> {
    const r = await this.pg.query(
      `SELECT last_zero_balance_msg_at FROM tg_bot_configs WHERE id = $1`,
      [configId],
    );
    const last = r.rows[0]?.last_zero_balance_msg_at;
    if (!last) return false;
    return Date.now() - new Date(last).getTime() < cooldownMs;
  }

  async markZeroBalanceNotified(configId: string): Promise<void> {
    await this.pg.query(
      `UPDATE tg_bot_configs SET last_zero_balance_msg_at = now() WHERE id = $1`,
      [configId],
    );
  }

  async clearZeroBalanceFlag(configId: string): Promise<void> {
    await this.pg.query(
      `UPDATE tg_bot_configs SET last_zero_balance_msg_at = NULL WHERE id = $1`,
      [configId],
    );
  }
}
