import {
  EMAIL_CODE_DAILY_FAILS,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_TTL_SECONDS,
  emailCodeKey,
  generateEmailCode,
  saveEmailCode,
  verifyEmailCode,
} from './email-code';
import { MAGIC_LINK_TTL_SECONDS } from './email.service';

/**
 * Код входа в письме — вместе со ссылкой. 08.12.2026 письмо открылось в
 * другом браузере: почтовый аккаунт завёлся там, исходная вкладка осталась на
 * экране входа, и человек через минуту вошёл по телефону — второй аккаунт.
 * Код вводится в той же вкладке, где запрашивали вход.
 */

function fakeRedis() {
  const data = new Map<string, string>();
  const ttl = new Map<string, number>();
  return {
    data,
    ttl,
    async get(key: string) { return data.has(key) ? data.get(key)! : null; },
    async set(key: string, value: string, ttlSeconds?: number) {
      data.set(key, value);
      if (ttlSeconds) ttl.set(key, ttlSeconds); else ttl.delete(key);
    },
    async del(key: string) { data.delete(key); ttl.delete(key); },
    async incr(key: string) {
      const n = Number(data.get(key) ?? '0') + 1;
      data.set(key, String(n));
      return n;
    },
    async expire(key: string, seconds: number) { if (data.has(key)) ttl.set(key, seconds); },
  };
}

const EMAIL = 'a@example.com';

describe('код входа из письма', () => {
  it('шесть цифр, с ведущими нулями', () => {
    for (let i = 0; i < 200; i++) expect(generateEmailCode()).toMatch(/^\d{6}$/);
  });

  it('живёт столько же, сколько ссылка', async () => {
    expect(EMAIL_CODE_TTL_SECONDS).toBe(MAGIC_LINK_TTL_SECONDS);
    const r = fakeRedis();
    await saveEmailCode(r, EMAIL, '012345');
    expect(r.ttl.get(emailCodeKey(EMAIL))).toBe(EMAIL_CODE_TTL_SECONDS);
  });

  it('верный код — ok и одноразовый', async () => {
    const r = fakeRedis();
    await saveEmailCode(r, EMAIL, '012345');
    expect(await verifyEmailCode(r, EMAIL, '012345')).toBe('ok');
    expect(await verifyEmailCode(r, EMAIL, '012345')).toBe('invalid');
  });

  it('пробелы и дефисы в вводе не мешают', async () => {
    const r = fakeRedis();
    await saveEmailCode(r, EMAIL, '012345');
    expect(await verifyEmailCode(r, EMAIL, ' 012-345 ')).toBe('ok');
  });

  it('кода не было — invalid, счётчик не заводится', async () => {
    const r = fakeRedis();
    expect(await verifyEmailCode(r, EMAIL, '012345')).toBe('invalid');
    expect([...r.data.keys()]).toEqual([]);
  });

  it(`${EMAIL_CODE_MAX_ATTEMPTS} неверных — код погашен, верный уже не пройдёт`, async () => {
    const r = fakeRedis();
    await saveEmailCode(r, EMAIL, '012345');
    for (let i = 1; i < EMAIL_CODE_MAX_ATTEMPTS; i++) expect(await verifyEmailCode(r, EMAIL, '999999')).toBe('invalid');
    expect(await verifyEmailCode(r, EMAIL, '999999')).toBe('too_many_attempts');
    expect(await verifyEmailCode(r, EMAIL, '012345')).toBe('invalid');
  });

  it('новое письмо — новый код и счётчик попыток с нуля', async () => {
    const r = fakeRedis();
    await saveEmailCode(r, EMAIL, '012345');
    for (let i = 1; i < EMAIL_CODE_MAX_ATTEMPTS; i++) await verifyEmailCode(r, EMAIL, '999999');
    await saveEmailCode(r, EMAIL, '543210');
    expect(await verifyEmailCode(r, EMAIL, '012345')).toBe('invalid');
    expect(await verifyEmailCode(r, EMAIL, '543210')).toBe('ok');
  });

  // Письмо можно запросить снова уже через минуту, а с ним — новые пять
  // попыток. Суточный потолок неверных вводов не даёт перебирать код
  // бесконечно: при нём ссылка из письма по-прежнему работает.
  it(`суточный потолок: после ${EMAIL_CODE_DAILY_FAILS} неверных вводов код не принимается до конца суток`, async () => {
    const r = fakeRedis();
    let fails = 0;
    while (fails < EMAIL_CODE_DAILY_FAILS) {
      await saveEmailCode(r, EMAIL, '012345');
      for (let i = 0; i < EMAIL_CODE_MAX_ATTEMPTS && fails < EMAIL_CODE_DAILY_FAILS; i++, fails++) {
        await verifyEmailCode(r, EMAIL, '999999');
      }
    }
    await saveEmailCode(r, EMAIL, '012345');
    expect(await verifyEmailCode(r, EMAIL, '012345')).toBe('too_many_attempts');
  });

  it('другой адрес — свои попытки', async () => {
    const r = fakeRedis();
    await saveEmailCode(r, EMAIL, '012345');
    await saveEmailCode(r, 'b@example.com', '111111');
    for (let i = 0; i < EMAIL_CODE_MAX_ATTEMPTS; i++) await verifyEmailCode(r, EMAIL, '999999');
    expect(await verifyEmailCode(r, 'b@example.com', '111111')).toBe('ok');
  });
});
