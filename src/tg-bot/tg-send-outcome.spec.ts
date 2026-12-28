import { GrammyError, HttpError } from 'grammy';
import { retryAfterMs, tgSendOutcome } from './tg-send-outcome';

/** Два одинаковых напоминания хуже одного пропущенного: повторяем, только когда Telegram точно не принял. */
describe('tgSendOutcome', () => {
  const api = (error_code: number, parameters: any = {}) =>
    new GrammyError('x', { ok: false, error_code, description: 'x', parameters } as any, 'sendMessage', {});
  const net = (code?: string, cause?: any) => new HttpError('x', Object.assign(new Error('x'), code ? { code } : {}, cause ? { cause } : {}) as any);

  it.each([
    ['429', api(429), 'not_sent'],
    ['502 от Bot API', api(502), 'not_sent'],
    ['имя не разрешилось', net('ENOTFOUND'), 'not_sent'],
    ['соединение не открылось', net('ECONNREFUSED'), 'not_sent'],
    ['причина вложена (fetch)', net(undefined, { code: 'EAI_AGAIN' }), 'not_sent'],
    ['бот заблокирован', api(403), 'refused'],
    ['чата нет', api(400), 'refused'],
    ['обрыв после отправки', net('ECONNRESET'), 'unknown'],
    ['таймаут', net('ETIMEDOUT'), 'unknown'],
    ['сеть без кода', net(), 'unknown'],
    ['не ошибка Telegram', new TypeError('x'), 'unknown'],
    ['пусто', undefined, 'unknown'],
  ] as const)('%s → %s', (_n, e, want) => {
    expect(tgSendOutcome(e)).toBe(want);
  });

  it('сколько ждать, если Telegram сказал сам', () => {
    expect(retryAfterMs(api(429, { retry_after: 90 }))).toBe(90_000);
    expect(retryAfterMs(api(429))).toBe(0);
    expect(retryAfterMs(net('ENOTFOUND'))).toBe(0);
  });
});
