import { CHAT_TOOLS } from '../chat/chat-tools';
import {
  GUEST_DENIAL,
  GUEST_LINKEON_TOOLS,
  PERSONAL_LINKEON_TOOLS,
  TELEGRAM_STAGE2_LINKEON_TOOLS,
  linkeonToolDenial,
} from './linkeon-tool-access';

/**
 * Сторож учёта: о каждом инструменте Linkeon решено, можно ли его постороннему.
 * Новый инструмент в CHAT_TOOLS без записи в одном из списков — красный тест,
 * а не молча открытый гостям (или молча закрытый владельцу).
 */
describe('права хода: каждый инструмент Linkeon учтён', () => {
  const chatNames = CHAT_TOOLS.map((t) => t.name);

  it('каждое имя CHAT_TOOLS — ровно в одном из личных и гостевых', () => {
    for (const name of chatNames) {
      const where = [PERSONAL_LINKEON_TOOLS.has(name), GUEST_LINKEON_TOOLS.has(name)].filter(Boolean).length;
      expect({ name, where }).toEqual({ name, where: 1 });
    }
  });

  it('в списках нет имён, которых нет в CHAT_TOOLS (опечатка, переименование)', () => {
    for (const set of [PERSONAL_LINKEON_TOOLS, GUEST_LINKEON_TOOLS, TELEGRAM_STAGE2_LINKEON_TOOLS]) {
      for (const name of set) expect(chatNames).toContain(name);
    }
  });

  it('этап 2 Telegram — подмножество личных', () => {
    for (const name of TELEGRAM_STAGE2_LINKEON_TOOLS) expect(PERSONAL_LINKEON_TOOLS.has(name)).toBe(true);
  });

  it('незнакомое имя с гостевым токеном — отказ', () => {
    expect(linkeonToolDenial('calendar_read', { channel: 'telegram', scope: 'guest' })).toBe(GUEST_DENIAL);
  });
});
