import { ChatService } from './chat.service';

jest.mock('../common/telegram-alert', () => ({
  sendTelegramAlert: jest.fn(async () => {}),
  sendTelegramPayload: jest.fn(async () => {}),
}));

function makeService(rows: any[] = []) {
  const calls: { sql: string; params: any[] }[] = [];
  const pg = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/FROM custom_chat_history/.test(sql)) return { rows };
      return { rows: [] };
    }),
  };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  const svc = new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined,
  );
  return { svc, calls };
}

describe('лента: строки из Telegram', () => {
  it('saveChannelRow пишет канал, ту же сессию пары и gate на живой аккаунт', async () => {
    const { svc, calls } = makeService();
    await svc.saveChannelRow('79990001122', '12', 'ai', 'ответ', 'telegram', 720);
    const ins = calls.find((c) => /INSERT INTO custom_chat_history/.test(c.sql))!;
    expect(ins.sql).toMatch(/\(session_id, sender_type, agent, content, message_type, tokens_used, channel\)/);
    expect(ins.sql).toMatch(/WHERE EXISTS \(SELECT 1 FROM user_id u WHERE u\.internal_id = \$7 AND u\.state = 'active'\)/);
    expect(ins.params).toEqual(['79990001122_12', 'ai', 12, 'ответ', 720, 'telegram', '79990001122']);
  });

  it('свой ассистент пользователя — agent NULL, ключ сессии с custom:', async () => {
    const { svc, calls } = makeService();
    await svc.saveChannelRow('u1', 'custom:5', 'human', 'идея', 'telegram');
    const ins = calls.find((c) => /INSERT INTO custom_chat_history/.test(c.sql))!;
    expect(ins.params).toEqual(['u1_custom:5', 'human', null, 'идея', 0, 'telegram', 'u1']);
  });

  it('getChatHistory отдаёт channel у строк Telegram и не добавляет поле веб-строкам', async () => {
    const t = new Date('2026-12-25T10:00:00Z');
    const { svc, calls } = makeService([
      { id: 2, sender_type: 'ai', content: 'b', created_at: t, tokens_used: 5, channel: 'telegram' },
      { id: 1, sender_type: 'human', content: 'a', created_at: t, tokens_used: 0, channel: null },
    ]);
    const { messages } = await svc.getChatHistory('u1', '12');
    const sel = calls.find((c) => /FROM custom_chat_history/.test(c.sql))!;
    expect(sel.sql).toMatch(/SELECT[\s\S]*\bchannel\b[\s\S]*FROM custom_chat_history/);
    expect(messages[0]).not.toHaveProperty('channel');
    expect(messages[1]).toMatchObject({ id: '2', type: 'assistant', channel: 'telegram' });
  });
});
