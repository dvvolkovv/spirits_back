import * as jwt from 'jsonwebtoken';
import { LINKEON_TOOL_TOKEN_TYPE, signLinkeonToolToken, verifyLinkeonToolToken } from './linkeon-tool.token';
import { linkeonRelayFields } from '../chat/linkeon-relay-fields';

const SECRET = process.env.JWT_SECRET || 'default_secret_change_me';
const ttl = (t: string) => { const p: any = jwt.decode(t); return p.exp - p.iat; };

describe('токен инструментов Linkeon: канал и права', () => {
  it('по умолчанию — веб, все права, 30 минут; поля в подписи не пишутся', () => {
    const t = signLinkeonToolToken('u1');
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'web', scope: 'full' });
    expect(ttl(t)).toBe(30 * 60);
    const p: any = jwt.decode(t);
    expect(p.channel).toBeUndefined();
    expect(p.scope).toBeUndefined();
  });

  // Токен уходит на релей, а ход через релей ограничен ~13 минутами — срок как
  // у веба, хотя канал в подписи остаётся (на нём держатся запреты Telegram).
  it('Telegram — 30 минут, как веб; права guest едут в подписи', () => {
    const t = signLinkeonToolToken('u1', { channel: 'telegram', scope: 'guest' });
    expect(verifyLinkeonToolToken(t)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'guest' });
    expect(ttl(t)).toBe(30 * 60);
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
    expect(verifyLinkeonToolToken(f.linkeon_token)).toEqual({ userId: 'u1', channel: 'telegram', scope: 'guest' });
  });
});
