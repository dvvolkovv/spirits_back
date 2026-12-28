import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TaskState } from '../calendar/calendar.types';
import { ReminderTargetService } from '../calendar/reminder-target.service';
import { Reminder, RemindersService } from '../calendar/reminders.service';
import { PgService } from '../common/services/pg.service';
import { instantToLocal } from '../common/timezone';
import { PushService } from '../push/push.service';
import { reminderText } from './tg-calendar-text';
import { TgConfigService } from './tg-config.service';
import { TgGrammyClient } from './tg-grammy.client';
import { ownerTgLanguage, tgText } from './tg-i18n';
import { TgIdentityService } from './tg-identity.service';
import { TgRelaySettings } from './tg-relay-settings';
import { TgRelayTurnService } from './tg-relay-turn.service';
import { retryAfterMs, tgSendOutcome } from './tg-send-outcome';

const MIN = 60_000;
const RETRY_AFTER = [1 * MIN, 5 * MIN, 15 * MIN];
/** Позже этого говорим, когда должно было прийти. */
const LATE_NOTE_MS = 5 * MIN;
/** Позже этого не шлём: сервер лежал полдня, вчерашнее «позвони в 9» только путает. */
const TOO_LATE_MS = 12 * 60 * MIN;
/** Свой предел: у клиента Telegram он больше восьми минут, и одна зависшая отправка держала бы все остальные. */
const SEND_TIMEOUT_MS = 1 * MIN;
const SNOOZE_MIN = 60;
const CALLBACK_RE = /^rem:(done|hour|stop):([0-9a-f-]{36}):(\d{4})(\d{2})(\d{2})$/i;

export function shouldRouteToReminders(data: string): boolean {
  return typeof data === 'string' && data.startsWith('rem:');
}

/**
 * Напоминания в срок: пуш и личка Telegram (спека 2026-12-28-tg-bot-calendar-reminders, раздел 4).
 * Строки и сроки — RemindersService; здесь решается, слать ли, куда и что делать при сбое.
 */
@Injectable()
export class ReminderDispatchService {
  private readonly logger = new Logger(ReminderDispatchService.name);
  private busy = false;

  constructor(
    private readonly reminders: RemindersService,
    private readonly target: ReminderTargetService,
    private readonly push: PushService,
    private readonly grammy: TgGrammyClient,
    private readonly identity: TgIdentityService,
    private readonly settings: TgRelaySettings,
    private readonly pg: PgService,
    private readonly configs: TgConfigService,
    private readonly relayTurn: TgRelayTurnService,
  ) {}

  @Cron('1 * * * * *')
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.reminders.releaseStuck();
      for (let batch = await this.reminders.claimDue(); batch.length; batch = await this.reminders.claimDue()) {
        await Promise.all(batch.map((r) => this.deliver(r).catch((e: any) => this.logger.error(`напоминание ${r.id}: ${e?.message}`))));
      }
    } catch (e: any) {
      this.logger.error(`напоминания: ${e?.message}`);
    } finally {
      this.busy = false;
    }
  }

  private async deliver(r: Reminder): Promise<void> {
    const now = new Date();
    let ready: Awaited<ReturnType<ReminderDispatchService['prepare']>>;
    try {
      ready = await this.prepare(r, now);
    } catch (e: any) {
      // Ещё ничего не ушло: брошенная здесь строка молча закрылась бы через десять минут.
      this.logger.warn(`напоминание ${r.id}: до отправки не дошло, через минуту заново: ${e?.message}`);
      return this.reminders.retry(r, new Date(now.getTime() + MIN), false);
    }
    if (!ready) return;
    const { lang, text, owner } = ready;

    const pushed = r.attempts === 1 && (await this.sendPush(r, lang, text));
    if (!owner) return this.reminders.advance(r, { now, sent: pushed });
    let sent: any;
    try {
      sent = await this.withTimeout(this.grammy.sendMessage(owner.tgUserId, text, this.keyboard(lang, r, r.occurrence.slice(0, 10))));
    } catch (e: any) {
      const outcome = tgSendOutcome(e);
      const wait = RETRY_AFTER[r.attempts - 1];
      this.logger.warn(`напоминание ${r.id} в Telegram: ${outcome}, попытка ${r.attempts}: ${e?.message}`);
      if (outcome === 'not_sent' && wait) return this.reminders.retry(r, new Date(now.getTime() + Math.max(wait, retryAfterMs(e))));
      return this.reminders.advance(r, { now, sent: pushed });
    }
    await this.reminders.advance(r, { now, sent: true, chatId: owner.tgUserId, messageId: sent?.message_id });
    await this.remember(r, owner.tgUserId, text)
      .catch((e: any) => this.logger.warn(`напоминание ${r.id} не записано в разговор: ${e?.message}`));
  }

  /** Что и куда слать; null — слать не надо, со строкой уже решено. Наружу здесь ничего не уходит. */
  private async prepare(r: Reminder, now: Date) {
    const lateMs = now.getTime() - r.dueAt.getTime();
    if (lateMs > TOO_LATE_MS) {
      this.logger.warn(`напоминание ${r.id} опоздало на ${Math.round(lateMs / MIN)} мин — не шлём`);
      await this.reminders.advance(r, { now });
      return null;
    }
    const state = await this.target.state(r).catch((e: any): TaskState | null => {
      this.logger.warn(`напоминание ${r.id}: дело не сверено, шлём как есть: ${e?.message}`);
      return null;
    });
    if (state?.state === 'gone') {
      await this.reminders.cancelByRef(r.userId, r.refUid!);
      return null;
    }
    if (state?.state === 'closed') {
      await this.reminders.advance(r, { now });
      return null;
    }
    // Срок у дня рутины есть, только если этот день перенесли: о нём — своя строка, даже если он уже прошёл.
    if (state?.due && !r.snoozed && (r.recurrence || state.due > now)) {
      await this.reminders.postpone(r, state.due, now);
      return null;
    }

    const lang = await ownerTgLanguage(this.pg, r.userId);
    const late = lateMs > LATE_NOTE_MS ? instantToLocal(r.dueAt, r.tz).slice(11, 16) : undefined;
    const text = reminderText(lang, { ...r, title: state?.title ?? r.title }, late);
    const owner = (await this.settings.calendarMode()) === 'on' ? await this.identity.getIdentityByLinkeonId(r.userId) : null;
    return { lang, text, owner };
  }

  /** Чтобы на «сделал» ассистент понял, о чём речь. */
  private async remember(r: Reminder, chatId: number, text: string): Promise<void> {
    const cfg = await this.configs.getActiveByTgChatId(chatId);
    if (cfg?.owner_user_id === r.userId) await this.relayTurn.recordReminder(cfg, text);
  }

  private async sendPush(r: Reminder, lang: string, body: string): Promise<boolean> {
    try {
      const tag = `reminder-${r.id}-${r.occurrence.slice(0, 10)}`;
      return (await this.push.sendPush(r.userId, { title: tgText(lang, 'rem_push_title'), body, url: '/chat', tag })) > 0;
    } catch (e: any) {
      this.logger.warn(`напоминание ${r.id}: пуш не ушёл: ${e?.message}`);
      return false;
    }
  }

  async handleCallback(cb: any): Promise<void> {
    await this.grammy.answerCallbackQuery(cb.id, {}).catch(() => undefined);
    const m = CALLBACK_RE.exec(String(cb?.data ?? ''));
    if (!m) return;
    const [, verb, id, y, mo, d] = m;
    const r = await this.reminders.get(id);
    if (!r) return;
    const owner = await this.identity.getIdentityByLinkeonId(r.userId);
    if (!owner || Number(owner.tgUserId) !== Number(cb?.from?.id)) return;

    const day = `${y}-${mo}-${d}`;
    const lang = await ownerTgLanguage(this.pg, r.userId, cb?.from?.language_code ?? null);
    try {
      if (verb === 'hour') {
        const at = await this.reminders.snooze(r, day, SNOOZE_MIN);
        return await this.edit(cb, tgText(lang, 'rem_hour', { title: r.title, time: instantToLocal(at, r.tz).slice(11, 16) }));
      }
      if (verb === 'stop') {
        // Снимать нечего — серия кончилась сама: человеку всё равно «больше не напомню».
        await this.reminders.cancel(r.userId, r.id);
        return await this.edit(cb, tgText(lang, 'rem_stopped', { title: r.title }));
      }
      if (await this.target.done(r, day)) return await this.edit(cb, tgText(lang, 'rem_done', { title: r.title }));
    } catch (e: any) {
      this.logger.warn(`кнопка напоминания ${id} (${verb}): ${e?.message}`);
    }
    await this.edit(cb, `⏰ ${r.title}\n${tgText(lang, 'rem_failed')}`, this.keyboard(lang, r, day));
  }

  /** Встречу нельзя «сделать», а через час она уже идёт. От повтора (не от «через час») можно отказаться. */
  private keyboard(lang: string, r: Reminder, day: string): any {
    const tail = `${r.id}:${day.replace(/-/g, '')}`;
    const button = (verb: 'done' | 'hour' | 'stop') => ({ text: tgText(lang, `rem_${verb}_btn` as const), callback_data: `rem:${verb}:${tail}` });
    const rows = [
      ...(r.source === 'linkeon_event' ? [] : [[button('done'), button('hour')]]),
      ...(r.recurrence && !r.snoozed ? [[button('stop')]] : []),
    ];
    return rows.length ? { reply_markup: { inline_keyboard: rows } } : {};
  }

  private async edit(cb: any, text: string, options: any = { reply_markup: { inline_keyboard: [] } }): Promise<void> {
    const chatId = cb?.message?.chat?.id;
    const messageId = cb?.message?.message_id;
    if (!chatId || !messageId) return;
    await this.grammy.editMessageText(chatId, messageId, text, options)
      .catch((e: any) => this.logger.warn(`напоминание: сообщение не поправлено: ${e?.message}`));
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Telegram не ответил за минуту')), SEND_TIMEOUT_MS); });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
  }
}
