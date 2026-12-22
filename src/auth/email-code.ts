/**
 * Код входа в письме — шесть цифр рядом со ссылкой.
 *
 * Зачем: ссылка из письма открывается там, куда её отправит почтовый клиент,
 * — часто это другой браузер или другое устройство. Аккаунт заводится там, а
 * вкладка, где человек запрашивал вход, так и остаётся на экране входа.
 * 08.12.2026 человек после этого вошёл по телефону и получил второй аккаунт.
 * Код вводят в той же вкладке, где запрашивали письмо.
 *
 * Код и ссылка одноразовые каждый сам по себе: открытая в другом браузере
 * ссылка код не гасит — именно этот случай код и закрывает.
 *
 * Лимиты как у кода из SMS (sms-code.ts): EMAIL_CODE_MAX_ATTEMPTS попыток на
 * код, исчерпавший их неверный ввод гасит код. Сверх того — суточный потолок
 * неверных вводов на адрес: письмо можно запросить снова уже через минуту, и
 * без потолка каждый новый код давал бы ещё пять попыток перебора. Ссылка из
 * письма при закрытом потолке работает как раньше.
 */
import * as crypto from 'crypto';

/**
 * Столько же, сколько ссылка (MAGIC_LINK_TTL_SECONDS в email.service.ts):
 * письмо одно, срок у его содержимого — один. Литерал, а не импорт —
 * email.service сам импортирует этот модуль; равенство держит
 * email-code.spec.ts.
 */
export const EMAIL_CODE_TTL_SECONDS = 600;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_DAILY_FAILS = 10;
const DAY_SECONDS = 24 * 60 * 60;

// Своё пространство, не `ml-*`: там токены ссылок (`ml-<token>`), их читает
// consumeMagicToken и перебирает debug-ручка.
export const emailCodeKey = (email: string) => `mlc:${email}`;
export const emailCodeAttemptsKey = (email: string) => `mlc-att:${email}`;
export const emailCodeDailyFailsKey = (email: string) => `mlc-fail-day:${email}`;

export type EmailCodeCheck = 'ok' | 'invalid' | 'too_many_attempts';

/** Те методы RedisService, которые нужны коду. */
export interface EmailCodeStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  incr(key: string): Promise<number>;
  expire(key: string, ttlSeconds: number): Promise<void>;
}

/** Шесть цифр, с ведущими нулями. */
export function generateEmailCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/** Новый код для адреса: прежний перестаёт действовать, попытки — с нуля. */
export async function saveEmailCode(store: EmailCodeStore, email: string, code: string): Promise<void> {
  await store.set(emailCodeKey(email), code, EMAIL_CODE_TTL_SECONDS);
  await store.del(emailCodeAttemptsKey(email));
}

/**
 * Сверить код. 'ok' — верный и уже погашен; 'invalid' — неверный, истёк или
 * не запрашивался; 'too_many_attempts' — попытки этого кода или суточный
 * потолок адреса исчерпаны.
 *
 * Порядок тот же, что в verifySmsCode: номер попытки — атомарным INCR до
 * чтения кода, поэтому параллельные запросы не получат больше попыток.
 */
export async function verifyEmailCode(store: EmailCodeStore, email: string, input: string): Promise<EmailCodeCheck> {
  const code = (input || '').replace(/\D/g, '');
  if (!(await store.get(emailCodeKey(email)))) return 'invalid';

  if (Number(await store.get(emailCodeDailyFailsKey(email))) >= EMAIL_CODE_DAILY_FAILS) {
    await burnEmailCode(store, email);
    return 'too_many_attempts';
  }

  const attempt = await store.incr(emailCodeAttemptsKey(email));
  if (attempt === 1) await store.expire(emailCodeAttemptsKey(email), EMAIL_CODE_TTL_SECONDS);
  if (attempt > EMAIL_CODE_MAX_ATTEMPTS) {
    await burnEmailCode(store, email);
    return 'too_many_attempts';
  }

  const stored = await store.get(emailCodeKey(email));
  if (!stored) return 'invalid';
  if (!sameCode(stored, code)) {
    const fails = await store.incr(emailCodeDailyFailsKey(email));
    if (fails === 1) await store.expire(emailCodeDailyFailsKey(email), DAY_SECONDS);
    if (attempt >= EMAIL_CODE_MAX_ATTEMPTS || fails >= EMAIL_CODE_DAILY_FAILS) {
      await burnEmailCode(store, email);
      return 'too_many_attempts';
    }
    return 'invalid';
  }

  await burnEmailCode(store, email);
  return 'ok';
}

/** Погасить код и его счётчик попыток. Суточный потолок остаётся. */
export async function burnEmailCode(store: Pick<EmailCodeStore, 'del'>, email: string): Promise<void> {
  await store.del(emailCodeKey(email));
  await store.del(emailCodeAttemptsKey(email));
}

function sameCode(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
