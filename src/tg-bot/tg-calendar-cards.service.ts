import { Injectable, Logger } from '@nestjs/common';
import { CalendarService } from '../calendar/calendar.service';
import { acceptProposal, dismissProposal } from '../calendar/proposal-accept';
import { ProposalCardsStore } from '../calendar/proposal-cards.store';
import { PgService } from '../common/services/pg.service';
import { instantToLocal, localToInstant } from '../common/timezone';
import { cardText, resultText, whenText } from './tg-calendar-text';
import { TgGrammyClient } from './tg-grammy.client';
import { ownerTgLanguage, tgText } from './tg-i18n';
import { TgIdentityService } from './tg-identity.service';

const CALLBACK_RE = /^cal:(ok|no):([0-9a-f-]{36})$/i;

export function shouldRouteToCalendarCards(data: string): boolean {
  return typeof data === 'string' && data.startsWith('cal:');
}

/**
 * Предложения календаря в Telegram: «Добавить» / «Отклонить» под сообщением. Карточка — всегда в
 * личку владельца (решение 28.12.2026: расписание в группы не показываем), нажатие засчитывается
 * только от его Telegram. Подтверждение — то же, что в вебе и лаунчере (proposal-accept.ts).
 */
@Injectable()
export class TgCalendarCardsService {
  private readonly logger = new Logger(TgCalendarCardsService.name);

  constructor(
    private readonly calendar: CalendarService,
    private readonly store: ProposalCardsStore,
    private readonly grammy: TgGrammyClient,
    private readonly identity: TgIdentityService,
    private readonly pg: PgService,
  ) {}

  /** Предложения хода — метками в ленту веба. */
  idsForTurn(userId: string, turn: string): Promise<string[]> {
    return this.store.idsForTurn(userId, turn);
  }

  /** Карточки хода — в личку. sourceChatId — где спросили: туда скажем, если личка закрыта. */
  async sendForTurn(i: { userId: string; turn: string; sourceChatId: number; lang: string }): Promise<void> {
    const ids = await this.store.take(i.userId, i.turn);
    if (!ids.length) return;
    const owner = await this.identity.getIdentityByLinkeonId(i.userId);
    let undelivered = !owner;
    for (const id of owner ? ids : []) {
      // Каждая — в своём try/catch: взятые карточки больше никому не отдадутся.
      try {
        const p = await this.calendar.getProposal(i.userId, id);
        if (!p) continue;
        const sent: any = await this.grammy.sendMessage(
          owner!.tgUserId, cardText(i.lang, p, instantToLocal(new Date(), p.timezone)), { reply_markup: this.keyboard(i.lang, id) },
        );
        if (sent?.message_id) await this.store.setMessage(id, owner!.tgUserId, sent.message_id);
        await this.closeReplaced(i.userId, i.lang, p.event.title, ids);
      } catch (e: any) {
        undelivered = true;
        this.logger.warn(`карточка события ${id} не отправлена: ${e?.message}`);
      }
    }
    if (undelivered && i.sourceChatId !== owner?.tgUserId) {
      await this.grammy.sendMessage(i.sourceChatId, tgText(i.lang, 'cal_dm_failed'))
        .catch((e: any) => this.logger.warn(`о закрытой личке не сказали (чат ${i.sourceChatId}): ${e?.message}`));
    }
  }

  async handleCallback(cb: any): Promise<void> {
    // Сразу: запись в календарь идёт секунды, а «часики» на кнопке ждать не должны.
    await this.grammy.answerCallbackQuery(cb.id, {}).catch(() => undefined);
    const m = CALLBACK_RE.exec(String(cb?.data ?? ''));
    if (!m) return;
    const [, verb, id] = m;
    const row = await this.store.owner(id);
    if (!row) return;
    const owner = await this.identity.getIdentityByLinkeonId(row.userId);
    if (!owner || Number(owner.tgUserId) !== Number(cb?.from?.id)) return;

    const lang = await ownerTgLanguage(this.pg, row.userId, cb?.from?.language_code ?? null);
    const p = await this.calendar.getProposal(row.userId, id);
    if (!p) return;
    const now = instantToLocal(new Date(), p.timezone);
    if (verb === 'ok' && p.status === 'pending' && this.expired(p, row.sentAt)) {
      await dismissProposal(this.calendar, row.userId, id);
      return this.edit(cb, tgText(lang, 'cal_past', { what: [p.event.title, whenText(lang, p.event, now)].join('\n') }));
    }
    const r = verb === 'ok' ? await acceptProposal(this.calendar, row.userId, id) : await dismissProposal(this.calendar, row.userId, id);
    if (r.outcome === 'failed') this.logger.warn(`карточка ${id}: не записано — ${r.error}`);
    await this.edit(cb, resultText(lang, p, r, now), r.outcome === 'failed' ? this.keyboard(lang, id) : undefined);
  }

  /** Время прошло, пока карточка ждала. Уже прошедшее на момент отправки («запиши вчерашнюю встречу») — не то. */
  private expired(p: { lastAt?: string; timezone: string }, sentAt: Date | null): boolean {
    if (!p.lastAt || !sentAt) return false;
    const last = localToInstant(p.lastAt, p.timezone);
    return last > sentAt && last <= new Date();
  }

  private keyboard(lang: string, id: string) {
    return { inline_keyboard: [[
      { text: tgText(lang, 'cal_add_btn'), callback_data: `cal:ok:${id}` },
      { text: tgText(lang, 'cal_no_btn'), callback_data: `cal:no:${id}` },
    ]] };
  }

  private async closeReplaced(userId: string, lang: string, title: string, keep: string[]): Promise<void> {
    for (const old of await this.store.replace(userId, title, keep)) {
      await this.edit({ message: { chat: { id: old.chatId }, message_id: old.messageId } }, tgText(lang, 'cal_replaced', { what: title }));
    }
  }

  private async edit(cb: any, text: string, keyboard: any = { inline_keyboard: [] }): Promise<void> {
    const chatId = cb?.message?.chat?.id;
    const messageId = cb?.message?.message_id;
    if (!chatId || !messageId) return;
    await this.grammy.editMessageText(chatId, messageId, text, { reply_markup: keyboard })
      .catch((e: any) => this.logger.warn(`карточка события: сообщение не поправлено: ${e?.message}`));
  }
}
