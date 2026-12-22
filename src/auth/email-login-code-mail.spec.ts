import { EmailService } from './email.service';

/**
 * Письмо входа несёт и ссылку, и шестизначный код. Код — для случая, когда
 * письмо открылось в другом браузере или на другом устройстве: его вводят в
 * той же вкладке, где запрашивали вход.
 */
function svcWithCapture() {
  const sent: any[] = [];
  const svc = new EmailService();
  (svc as any).transporter = { sendMail: async (m: any) => { sent.push(m); return { messageId: 'ok' }; } };
  return { svc, sent };
}

describe('письмо входа', () => {
  it('с кодом — код в письме, ссылка на месте', async () => {
    const { svc, sent } = svcWithCapture();
    await svc.sendMagicLink('a@example.com', 'tok-1', '012345');
    expect(sent).toHaveLength(1);
    expect(sent[0].html).toContain('012345');
    expect(sent[0].html).toContain('/webhook/auth/email/confirm?token=tok-1');
    // Код — и в теме: его видно в списке писем, не открывая письма.
    expect(sent[0].subject).toContain('012345');
  });

  it('без кода (старые вызовы) — письмо как раньше, без пустого места под код', async () => {
    const { svc, sent } = svcWithCapture();
    await svc.sendMagicLink('a@example.com', 'tok-1');
    expect(sent[0].html).toContain('/webhook/auth/email/confirm?token=tok-1');
    expect(sent[0].subject).toBe('Вход в linkeon.io');
  });

  it('generateLoginCode сохраняет код на срок ссылки и отдаёт его', async () => {
    const store = new Map<string, string>();
    const redis = {
      set: jest.fn(async (k: string, v: string) => { store.set(k, v); }),
      del: jest.fn(async (k: string) => { store.delete(k); }),
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      incr: jest.fn(), expire: jest.fn(),
    };
    const svc = new EmailService(redis as any);
    const code = await svc.generateLoginCode('a@example.com');
    expect(code).toMatch(/^\d{6}$/);
    expect(await svc.verifyLoginCode('a@example.com', code)).toBe('ok');
  });
});

/**
 * consumeMagicToken читал `ml-${token}` без проверки формата. Подставив в
 * ссылку token=rate-global:10m (или ключ кода), можно было прочитать чужой
 * ключ того же пространства как «почту» и завести аккаунт с мусорным адресом.
 * Токен — 32 случайных байта в base64url, ровно 43 знака.
 */
describe('consumeMagicToken — только токены своего формата', () => {
  const make = () => {
    const store = new Map<string, string>([['ml-rate-global:10m', '7'], ['mlc:a@example.com', '012345']]);
    const redis = {
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      del: jest.fn(async (k: string) => { store.delete(k); }),
      set: jest.fn(async (k: string, v: string) => { store.set(k, v); }),
    };
    return { svc: new EmailService(redis as any), redis, store };
  };

  it.each(['rate-global:10m', 'code:a@example.com', '', 'short', 'x'.repeat(44), 'a'.repeat(42) + ':'])('«%s» — null, в Redis не ходит', async (bad) => {
    const { svc, redis } = make();
    expect(await svc.consumeMagicToken(bad)).toBeNull();
    expect(redis.get).not.toHaveBeenCalled();
  });

  it('настоящий токен работает как раньше', async () => {
    const { svc } = make();
    const token = await svc.generateMagicToken('a@example.com');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await svc.consumeMagicToken(token)).toBe('a@example.com');
    expect(await svc.consumeMagicToken(token)).toBeNull();
  });

  it('ключ кода не в пространстве ссылок (ml-*)', async () => {
    const { svc, store } = make();
    await svc.generateLoginCode('b@example.com');
    expect([...store.keys()].filter((k) => k.startsWith('ml-') && k.includes('b@example.com'))).toEqual([]);
  });
});
