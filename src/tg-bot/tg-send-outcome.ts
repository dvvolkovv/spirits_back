import { GrammyError, HttpError } from 'grammy';

/**
 * Чем кончилась неудачная отправка:
 *   not_sent — Telegram точно не принял (лимит, сбой Bot API, соединение не открылось): можно повторить;
 *   refused  — отказ по существу (бот заблокирован, чата нет): повторять незачем;
 *   unknown  — обрыв или таймаут после отправки: сообщение могло дойти, повтор дал бы второе такое же.
 */
export type TgSendOutcome = 'not_sent' | 'refused' | 'unknown';

const NOT_CONNECTED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export function tgSendOutcome(e: unknown): TgSendOutcome {
  if (e instanceof GrammyError) return e.error_code === 429 || e.error_code >= 500 ? 'not_sent' : 'refused';
  if (e instanceof HttpError) {
    const inner = e.error as any;
    return NOT_CONNECTED.has(inner?.code ?? inner?.cause?.code) ? 'not_sent' : 'unknown';
  }
  return 'unknown';
}

/** Сколько Telegram просит подождать (429), мс; не просит — 0. */
export function retryAfterMs(e: unknown): number {
  return e instanceof GrammyError ? (e.parameters?.retry_after ?? 0) * 1000 : 0;
}
