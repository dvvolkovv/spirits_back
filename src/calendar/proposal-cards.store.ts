import { Injectable } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';

/** За сколько прежняя неотвеченная карточка считается той же просьбой, а не отдельной. */
const REPLACE_WINDOW = '1 hour';

/**
 * Предложения, которые ушли карточками в Telegram. Какому ходу принадлежит предложение, решает
 * метка хода из подписанного токена (calendar_proposals.chat_turn_id), а не владелец и время:
 * иначе карточка веб-хода или другой группы ушла бы не туда.
 */
@Injectable()
export class ProposalCardsStore {
  constructor(private readonly pg: PgService) {}

  /** Все предложения хода — для ленты веба. */
  async idsForTurn(userId: string, turn: string): Promise<string[]> {
    const r = await this.pg.query(
      `SELECT id FROM calendar_proposals WHERE user_id = $1 AND chat_turn_id = $2 ORDER BY created_at, id`, [userId, turn],
    );
    return r.rows.map((x: any) => x.id);
  }

  /** Забрать на отправку: каждое предложение отдаётся один раз. */
  async take(userId: string, turn: string): Promise<string[]> {
    const r = await this.pg.query(
      `UPDATE calendar_proposals SET tg_sent_at = now()
        WHERE user_id = $1 AND chat_turn_id = $2 AND tg_sent_at IS NULL AND status = 'pending'
        RETURNING id, created_at`,
      [userId, turn],
    );
    return r.rows.sort((a: any, b: any) => a.created_at - b.created_at).map((x: any) => x.id);
  }

  async setMessage(id: string, chatId: number, messageId: number): Promise<void> {
    await this.pg.query(`UPDATE calendar_proposals SET tg_chat_id = $2, tg_message_id = $3 WHERE id = $1`, [id, chatId, messageId]);
  }

  async owner(id: string): Promise<{ userId: string; sentAt: Date | null } | null> {
    const r = await this.pg.query(`SELECT user_id, tg_sent_at FROM calendar_proposals WHERE id = $1`, [id]);
    return r.rows[0] ? { userId: r.rows[0].user_id, sentAt: r.rows[0].tg_sent_at } : null;
  }

  /** Новая карточка с тем же названием («нет, в десять») закрывает прежнюю неотвеченную. */
  async replace(userId: string, title: string, keep: string[]): Promise<{ id: string; chatId: number; messageId: number }[]> {
    const r = await this.pg.query(
      `UPDATE calendar_proposals SET status = 'dismissed'
        WHERE user_id = $1 AND status = 'pending' AND tg_message_id IS NOT NULL AND id <> ALL($3::uuid[])
          AND lower(btrim(event->>'title')) = lower(btrim($2)) AND created_at > now() - interval '${REPLACE_WINDOW}'
        RETURNING id, tg_chat_id, tg_message_id`,
      [userId, title, keep],
    );
    return r.rows.map((x: any) => ({ id: x.id, chatId: Number(x.tg_chat_id), messageId: Number(x.tg_message_id) }));
  }
}
