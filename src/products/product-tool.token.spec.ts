import * as jwt from 'jsonwebtoken';
import { signProductToolToken, verifyProductToolToken, PRODUCT_TOOL_TOKEN_TYPE } from './product-tool.token';

describe('токен инструмента продуктов', () => {
  const OLD = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'test-secret-for-product-tool'; });
  afterAll(() => { process.env.JWT_SECRET = OLD; });

  it('свой токен разбирается обратно в того же владельца', () => {
    expect(verifyProductToolToken(signProductToolToken('79030169187')).userId).toBe('79030169187');
  });

  // Канал хода — часть подписи, как и владелец: правка из Telegram должна лечь
  // в product_turns с channel='telegram', и подменить его запросом нельзя.
  it('канал по умолчанию — web', () => {
    expect(verifyProductToolToken(signProductToolToken('79030169187'))).toEqual({
      userId: '79030169187',
      channel: 'web',
      turn: null,
    });
  });

  it('токен Telegram разбирается с каналом telegram', () => {
    expect(verifyProductToolToken(signProductToolToken('79030169187', 'telegram'))).toEqual({
      userId: '79030169187',
      channel: 'telegram',
      turn: null,
    });
  });

  // Обратная совместимость: токены, выпущенные до появления канала (живые на
  // релее до 30 минут после выката), обязаны работать дальше — это веб.
  it('токен без канала (выпущенный до правки) разбирается как web', () => {
    const legacy = jwt.sign({ userId: '79030169187', type: PRODUCT_TOOL_TOKEN_TYPE }, process.env.JWT_SECRET!);
    expect(verifyProductToolToken(legacy)).toEqual({ userId: '79030169187', channel: 'web', turn: null });
  });

  // Незнакомый канал подписать можем только мы сами, то есть это ошибка в коде.
  // Молча записать его «вебом» — значит соврать в истории правок.
  it('незнакомый канал — отказ, а не молчаливый web', () => {
    const odd = jwt.sign(
      { userId: '79030169187', type: PRODUCT_TOOL_TOKEN_TYPE, channel: 'sms' },
      process.env.JWT_SECRET!,
    );
    expect(() => verifyProductToolToken(odd)).toThrow(/канал/i);
  });

  it('чужая подпись отвергается', () => {
    const alien = jwt.sign({ userId: '79030169187', type: PRODUCT_TOOL_TOKEN_TYPE }, 'not-our-secret');
    expect(() => verifyProductToolToken(alien)).toThrow();
  });

  // Тип проверяется ЯВНО. Без него access-токен пользователя (тот же секрет,
  // тот же userId) открывал бы эту точку — то есть утечка access-токена
  // превращалась бы ещё и в правку продуктов, а наш токен на релее работал бы
  // как полный ключ от аккаунта. JwtGuard симметрично требует type='access'
  // (src/common/guards/jwt.guard.ts:25), поэтому обратная подмена тоже закрыта.
  it('access-токен пользователя сюда не годится', () => {
    const access = jwt.sign({ userId: '79030169187', sub: '79030169187', type: 'access' }, process.env.JWT_SECRET!);
    expect(() => verifyProductToolToken(access)).toThrow(/тип/i);
  });

  it('просроченный токен отвергается', () => {
    const stale = jwt.sign(
      { userId: '79030169187', type: PRODUCT_TOOL_TOKEN_TYPE },
      process.env.JWT_SECRET!,
      { expiresIn: -60 },
    );
    expect(() => verifyProductToolToken(stale)).toThrow();
  });

  // Токен живёт дольше хода (RELAY_TURN_BUDGET_MS = 10 мин), иначе длинная
  // правка упёрлась бы в протухшую подпись на последнем шаге, и ассистент
  // потерял бы доступ к продукту посреди собственной работы.
  it('живёт дольше одного хода', () => {
    const p: any = jwt.decode(signProductToolToken('79030169187'));
    expect((p.exp - p.iat) * 1000).toBeGreaterThan(600_000);
  });

  it('веб-токен — 30 минут, как и был', () => {
    const p: any = jwt.decode(signProductToolToken('79030169187', 'web'));
    expect(p.exp - p.iat).toBe(30 * 60);
  });

  // У хода Telegram-бота на локальном CLI таймаута нет (tg-router: timeoutMs 0
  // — прогресс виден статусом в чате). 30 минут оборвали бы доступ к продуктам
  // посреди долгого хода; 2 часа — дольше любого разумного хода бота и заметно
  // короче суток. Токену для релея срок срезают (ttlSeconds, ниже).
  it('токен Telegram — 2 часа', () => {
    const p: any = jwt.decode(signProductToolToken('79030169187', 'telegram'));
    expect(p.exp - p.iat).toBe(2 * 60 * 60);
  });

  // ttlSeconds — потолок срока, а не поле подписи: токен, который уходит на
  // релей (products-relay-fields.ts), живёт не дольше хода там. Продлить срок
  // канала им нельзя.
  it('ttlSeconds ограничивает срок сверху и в подпись не попадает', () => {
    const t = signProductToolToken('79030169187', 'telegram', { ttlSeconds: 30 * 60 });
    const p: any = jwt.decode(t);
    expect(p.exp - p.iat).toBe(30 * 60);
    expect(p.ttlSeconds).toBeUndefined();
    expect(verifyProductToolToken(t)).toEqual({ userId: '79030169187', channel: 'telegram', turn: null });
    const longer: any = jwt.decode(signProductToolToken('79030169187', 'web', { ttlSeconds: 24 * 60 * 60 }));
    expect(longer.exp - longer.iat).toBe(30 * 60);
  });

  // 0 и меньше jsonwebtoken подписал бы мёртвым токеном, NaN и дробное
  // отверг бы невнятно. Всё это — ошибка в коде: отказ своим текстом.
  it.each([[0], [-60], [NaN], [1.5]])('ttlSeconds=%p — отказ при выпуске', (ttlSeconds) => {
    expect(() => signProductToolToken('79030169187', 'web', { ttlSeconds })).toThrow(/Срок/);
  });

  // Срок берётся по каналу; незнакомый канал без проверки дал бы expiresIn
  // undefined — то есть токен без срока вовсе.
  it('незнакомый канал при выпуске — отказ, а не вечный токен', () => {
    expect(() => signProductToolToken('79030169187', 'sms' as any)).toThrow(/канал/i);
  });

  // Справка (platform-kb, 24.10.2026): язык, клиент, область и вид ассистента
  // едут в подписи, как владелец и канал, — их не пишет модель.
  describe('поля справки', () => {
    it('lang, client, scope=help и agent переживают подпись и разбор', () => {
      const t = signProductToolToken('u-test', 'telegram', { lang: 'en', client: 'telegram', scope: 'help', agent: 'custom' });
      expect(verifyProductToolToken(t)).toEqual({
        userId: 'u-test', channel: 'telegram', lang: 'en', client: 'telegram', scope: 'help', agent: 'custom', turn: null,
      });
    });

    it('scope=full в токен не пишется: его отсутствие и есть full', () => {
      const t = signProductToolToken('u-test', 'web', { scope: 'full' });
      expect((jwt.decode(t) as any).scope).toBeUndefined();
      expect(verifyProductToolToken(t)).toEqual({ userId: 'u-test', channel: 'web', turn: null });
    });

    it('без полей — токен прежнего вида', () => {
      expect(verifyProductToolToken(signProductToolToken('u-test'))).toEqual({ userId: 'u-test', channel: 'web', turn: null });
    });

    it.each([
      ['lang', { lang: 'xx' }],
      ['client', { client: 'tv' }],
      ['scope', { scope: 'all' }],
      ['agent', { agent: 'bot' }],
    ])('незнакомое %s при выпуске — отказ', (_field, opts) => {
      expect(() => signProductToolToken('u-test', 'web', opts as any)).toThrow(/Неизвестное значение/);
    });

    it('незнакомое значение в подписанном токене — отказ при разборе', () => {
      const odd = jwt.sign({ userId: 'u-test', type: PRODUCT_TOOL_TOKEN_TYPE, channel: 'web', scope: 'root' }, process.env.JWT_SECRET!);
      expect(() => verifyProductToolToken(odd)).toThrow(/Неизвестное значение scope/);
    });
  });
});
