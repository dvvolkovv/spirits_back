import * as jwt from 'jsonwebtoken';
import { LINKEON_TOOL_TOKEN_TYPE, signLinkeonToolToken, verifyLinkeonToolToken } from './linkeon-tool.token';
import { linkeonRelayFields } from '../chat/linkeon-relay-fields';
import { CHANNEL_TOOL_TOKEN_TTL_SECONDS, CHANNEL_TURN_DEADLINE_MS } from '../common/relay-budget';

const SECRET = process.env.JWT_SECRET || 'default_secret_change_me';
const ttl = (t: string) => { const p: any = jwt.decode(t); return p.exp - p.iat; };

describe('токен инструментов Linkeon: канал и права', () => {
  it('по умолчанию — веб, все права, 30 минут; поля в подписи не пишутся', () => {
    const t = signLinkeonToolToken('u1');
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'web', scope: 'full', turn: null });
    expect(ttl(t)).toBe(30 * 60);
    const p: any = jwt.decode(t);
    expect(p.channel).toBeUndefined();
    expect(p.scope).toBeUndefined();
  });

  // Ход Telegram через релей идёт до CHANNEL_TURN_DEADLINE_MS (runChannelTurn),
  // и токен его инструментов обязан дожить до конца хода — иначе долгий ход
  // в конце теряет инструменты. Срок — от потолка хода, при любых правах.
  it('Telegram — не короче потолка хода канала; права guest едут в подписи', () => {
    const t = signLinkeonToolToken('u1', { channel: 'telegram', scope: 'guest' });
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'guest', turn: null });
    expect(ttl(t)).toBeGreaterThan(CHANNEL_TURN_DEADLINE_MS / 1000);
    expect(ttl(t)).toBe(CHANNEL_TOOL_TOKEN_TTL_SECONDS);
    expect(ttl(signLinkeonToolToken('u1', { channel: 'telegram', scope: 'full' }))).toBe(CHANNEL_TOOL_TOKEN_TTL_SECONDS);
  });

  it('linkeonRelayFields для Telegram — тот же срок, для веба — 30 минут', () => {
    expect(ttl(linkeonRelayFields('u1', 'tg_1_12_ru', { channel: 'telegram', scope: 'full' }).linkeon_token))
      .toBe(CHANNEL_TOOL_TOKEN_TTL_SECONDS);
    expect(ttl(linkeonRelayFields('u1', 'u1_a1').linkeon_token)).toBe(30 * 60);
  });

  it('незнакомое значение в подписи — отказ', () => {
    const bad = jwt.sign({ userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, channel: 'sms' }, SECRET, { expiresIn: 60 });
    expect(() => verifyLinkeonToolToken(bad)).toThrow(/канал/);
    const bad2 = jwt.sign({ userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, scope: 'admin' }, SECRET, { expiresIn: 60 });
    expect(() => verifyLinkeonToolToken(bad2)).toThrow(/права/);
  });

  it('незнакомый канал при выпуске — ошибка в коде, вечный токен не выпускается', () => {
    expect(() => signLinkeonToolToken('u1', { channel: 'sms' as any })).toThrow(/канал/);
  });

  // Унаследованный ключ объекта (toString): проверка канала — по списку, не по ключам.
  it('канал toString при выпуске — тоже ошибка', () => {
    expect(() => signLinkeonToolToken('u1', { channel: 'toString' as any })).toThrow(/канал/);
  });

  it('незнакомые права при выпуске — ошибка', () => {
    expect(() => signLinkeonToolToken('u1', { scope: 'admin' as any })).toThrow(/права/);
  });

  it('telegram без явных прав — ошибка, полные права молча не выдаются', () => {
    expect(() => signLinkeonToolToken('u1', { channel: 'telegram' })).toThrow(/права/);
  });

  it('linkeonRelayFields передаёт канал и права в токен', () => {
    const f = linkeonRelayFields('u1', 'tg_1_12_ru', { channel: 'telegram', scope: 'guest' });
    expect(verifyLinkeonToolToken(f.linkeon_token)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'guest', turn: null });
  });
});

/**
 * Метка хода (задача 23): по ней generate_video пишет video_jobs.chat_turn_id,
 * а ход Telegram находит свои ролики. Формат — как у токена продуктов (uuid).
 */
describe('токен инструментов Linkeon: метка хода', () => {
  const TURN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  afterEach(() => jest.restoreAllMocks());

  it('метка едет в подписи и возвращается при разборе', () => {
    const t = signLinkeonToolToken('u1', { channel: 'telegram', scope: 'full', turn: TURN });
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'full', turn: TURN });
    expect((jwt.decode(t) as any).turn).toBe(TURN);
  });

  it('у веба метка тоже принимается', () => {
    expect(verifyLinkeonToolToken(signLinkeonToolToken('u1', { turn: TURN })).turn).toBe(TURN);
  });

  it.each(['', 'not-a-uuid', `${TURN}x`, `{${TURN}}`])('кривая метка %p при выпуске — ошибка в коде', (turn) => {
    expect(() => signLinkeonToolToken('u1', { turn })).toThrow(/метка хода/i);
  });

  it('без метки — turn: null, поля в подписи нет', () => {
    const t = signLinkeonToolToken('u1', { channel: 'telegram', scope: 'guest' });
    expect(verifyLinkeonToolToken(t).turn).toBeNull();
    expect(Object.keys(jwt.decode(t) as any)).not.toContain('turn');
  });

  // Веб метку не передаёт: его токен должен остаться тем же до байта — с
  // теми же полями в том же порядке, что до задачи 23. У Telegram те же поля
  // в том же порядке; срок — от потолка хода канала (CHANNEL_TOOL_TOKEN_TTL_SECONDS).
  it('токен без метки побайтно прежний', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_767_000_000_000);
    expect(signLinkeonToolToken('u1')).toBe(
      jwt.sign({ userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE }, SECRET, { expiresIn: 30 * 60 }),
    );
    expect(signLinkeonToolToken('u1', { channel: 'telegram', scope: 'guest' })).toBe(
      jwt.sign(
        { userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, channel: 'telegram', scope: 'guest' },
        SECRET,
        { expiresIn: CHANNEL_TOOL_TOKEN_TTL_SECONDS },
      ),
    );
  });

  // Подписать кривую метку могли только вручную нашим секретом. Как у
  // продуктов: токен не роняется, метка просто не находит ни одного ролика.
  it('кривая метка в подписи — turn: null, токен принимается', () => {
    const bad = jwt.sign({ userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, turn: 'nope' }, SECRET, { expiresIn: 60 });
    expect(verifyLinkeonToolToken(bad)).toEqual({ userId: 'u1', channel: 'web', scope: 'full', turn: null });
  });

  it('linkeonRelayFields передаёт метку в токен', () => {
    const f = linkeonRelayFields('u1', 'tg_1_12_ru', { channel: 'telegram', scope: 'full', turn: TURN });
    expect(verifyLinkeonToolToken(f.linkeon_token).turn).toBe(TURN);
  });
});
