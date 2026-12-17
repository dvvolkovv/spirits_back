import { Readable } from 'stream';
import axios from 'axios';
import { ChatService } from './chat.service';
import { ChatController } from './chat.controller';

jest.mock('axios');
jest.mock('../common/telegram-alert', () => ({
  sendTelegramAlert: jest.fn(async () => {}),
  sendTelegramPayload: jest.fn(async () => {}),
}));

/**
 * Жалоба 17.12.2026: Алексей «переключился на английский» — между шагами
 * работы написал «Files are present. Let me look at the scratch working
 * dirs…», и человек минуту видел только её. Английская рабочая заметка в
 * русском ходе отсекается (english-note-filter.ts) у всех трёх потребителей
 * потока релея — веб-ход, ход с файлом, agentReply — и в потоке клиенту, и в
 * истории.
 */

const AGENT = { id: 10, name: 'Алексей', display_name: 'Алексей', description: '', system_prompt: '', category: 'business' };
const ev = (e: object) => `data: ${JSON.stringify(e)}\n`;
const NOTE = 'Files are present. Let me look at the scratch working dirs and the text of v7.';
const STREAM = [
  ev({ type: 'delta', text: 'Files are present. ' }),
  ev({ type: 'delta', text: 'Let me look at the scratch working dirs and the text of v7.' }),
  ev({ type: 'tool', tool: 'Bash', input: '{}' }),
  ev({ type: 'delta', text: 'Сверяю ссылки.' }),
  ev({ type: 'tool', tool: 'Bash', input: '{}' }),
  ev({ type: 'delta', text: 'Я внёс правки.' }),
  ev({ type: 'done', costUsd: 0.1 }),
];
const CLEAN = 'Сверяю ссылки.\n\nЯ внёс правки.';

function makeService() {
  const calls: { sql: string; params: any[] }[] = [];
  const pg = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/SELECT tokens FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ tokens: 1_000_000 }] };
      if (/AS spent/.test(sql)) return { rows: [{ spent: 0 }] };
      if (/FROM agents WHERE id/.test(sql)) return { rows: [AGENT] };
      if (/SELECT profile_data FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ profile_data: {} }] };
      return { rows: [] };
    }),
  };
  const language = { resolveUserLanguage: jest.fn(async (_uid: string, hint?: string) => hint || 'ru') };
  const tracked: { name: string; props: any }[] = [];
  const events = { track: jest.fn((name: string, p: any) => tracked.push({ name, props: p.props })) };
  const svc = new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, events as any, undefined,
  );
  return { svc, calls, tracked };
}

const post = jest.fn();
beforeEach(() => {
  post.mockReset();
  (axios as any).default = { post };
  (axios as any).post = post;
});

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

function newRes(): any {
  return {
    status: jest.fn().mockReturnThis(), setHeader: jest.fn(), write: jest.fn(() => true),
    end: jest.fn(), json: jest.fn().mockReturnThis(), send: jest.fn().mockReturnThis(),
  };
}
function writes(res: any): any[] {
  const out: any[] = [];
  for (const c of res.write.mock.calls) {
    for (const line of String(c[0]).split('\n')) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* не JSON — не наше */ }
    }
  }
  return out;
}
const items = (res: any) => writes(res).filter((w) => w.type === 'item').map((w) => w.content);
const ends = (res: any) => writes(res).filter((w) => w.type === 'end');
const saved = (calls: { params: any[] }[]) => calls.flatMap((c) => c.params).filter((p) => typeof p === 'string');

function webTurn(svc: ChatService, res: any, message = 'внеси правки', requestLang?: string) {
  return (svc as any).streamUniversalAgent(
    'u1', message, '10', '10', [], '', res, 'Алексей', '', '', undefined, false, undefined, requestLang,
  );
}

describe('английская рабочая заметка в русском ходе', () => {
  it('веб-ход: нет ни в потоке клиенту, ни в end, ни в истории; счётчик — в chat_quality', async () => {
    const { svc, calls, tracked } = makeService();
    post.mockResolvedValueOnce({ data: Readable.from(STREAM) });
    const res = newRes();
    await webTurn(svc, res);
    await settle();

    expect(items(res).join('')).toBe(CLEAN);
    expect(ends(res)[0].content).toBe(CLEAN);
    expect(saved(calls)).toContain(CLEAN);
    expect(saved(calls).some((s) => s.includes('Files are present'))).toBe(false);
    expect(tracked.find((e) => e.name === 'chat_quality')?.props.en_notes_dropped).toBe(1);
  });

  it('веб-ход: отсечённая заметка не возвращается через result и не запускает повтор хода', async () => {
    const { svc } = makeService();
    post.mockResolvedValue({
      data: Readable.from([
        ev({ type: 'delta', text: NOTE }),
        ev({ type: 'tool', tool: 'Bash', input: '{}' }),
        ev({ type: 'result', text: NOTE }),
        ev({ type: 'done', costUsd: 0.1 }),
      ]),
    });
    const res = newRes();
    await webTurn(svc, res);
    await settle();

    expect(items(res).join('')).not.toContain('Files are present');
    // Повтор «пустого потока» (self-heal) прогнал бы весь ход с инструментами заново.
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('веб-ход на английском (язык профиля en) — заметка остаётся', async () => {
    const { svc } = makeService();
    post.mockResolvedValueOnce({ data: Readable.from(STREAM) });
    const res = newRes();
    await webTurn(svc, res, 'fix the contract', 'en');
    await settle();

    expect(items(res).join('')).toBe(`${NOTE}\n\n${CLEAN}`);
  });

  it('ход с файлом: нет ни в потоке клиенту, ни в end, ни в истории', async () => {
    const { svc, calls } = makeService();
    post.mockResolvedValueOnce({ data: Readable.from(STREAM) });
    const jwtSvc = { verify: jest.fn(() => ({ type: 'access', userId: 'u1' })) };
    const ctrl = new ChatController(svc, jwtSvc as any, null as any, undefined);
    const req = {
      headers: { authorization: 'Bearer t' },
      files: [{ originalname: 'a.docx', buffer: Buffer.from('x'), mimetype: 'application/octet-stream', size: 1 }],
      body: { message: 'внеси правки в договор', assistantId: '10' },
    } as any;
    const res = newRes();
    await ctrl.uploadAndChat(req, res);
    await settle();

    expect(items(res).join('')).toBe(CLEAN);
    expect(ends(res)[0].content).toBe(CLEAN);
    expect(saved(calls)).toContain(CLEAN);
  });

  it('agentReply (рутины, голос, TG): возвращённый текст без заметки', async () => {
    const { svc } = makeService();
    post.mockResolvedValueOnce({ data: Readable.from(STREAM) });
    await expect(svc.generateAgentReply('u1', '10', 'напомни')).resolves.toBe(CLEAN);
  });
});
