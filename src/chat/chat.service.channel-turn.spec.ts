import { Readable } from 'stream';
import axios from 'axios';
import { ChatService, RelaySessionBusyError } from './chat.service';
import { RelayDrainingError } from './relay-drain-retry';
import { SEAT_TOKENS_PER_USD } from '../common/billing-rates';

jest.mock('axios');
jest.mock('../common/telegram-alert', () => ({
  sendTelegramAlert: jest.fn(async () => {}),
  sendTelegramPayload: jest.fn(async () => {}),
}));
const mockForms: Array<{ parts: Array<[string, any, any]> }> = [];
jest.mock('form-data', () => jest.fn().mockImplementation(() => {
  const f: any = { parts: [] as any[] };
  f.append = (k: string, v: any, o?: any) => { f.parts.push([k, v, o]); };
  f.getHeaders = () => ({});
  mockForms.push(f);
  return f;
}));

/**
 * Ход релея для внешнего канала (Telegram) — ChatService.runChannelTurn,
 * спека 2026-12-25-tg-bot-via-relay-design.md, разделы 1, 1а и 4.
 */

/** Поток релея: событие — строкой `data: {json}\n`, Buffer — как есть (куски посреди символа). */
function sseStream(events: any[]): Readable {
  const s = new Readable({ read() {} });
  process.nextTick(() => {
    for (const ev of events) s.push(Buffer.isBuffer(ev) ? ev : `data: ${JSON.stringify(ev)}\n`);
    s.push(null);
  });
  return s;
}

function makeService(store?: { persist: jest.Mock }) {
  const pg = { query: jest.fn(async () => ({ rows: [] })) };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  return new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    store as any,
  );
}

const USAGE = { input: 1000, output: 100, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0 };
const LINKEON = { linkeon_token: 'tok', linkeon_mcp_url: 'https://my.linkeon.io/webhook/mcp/linkeon', fs_key: 'a'.repeat(32) };
const base = {
  userId: 'u1', relaySid: 'tg_7_12_ru', systemPrompt: 'Персона', history: 'USER: привет', message: 'сделай таблицу',
  linkeon: LINKEON, billingContext: 'tg', alertAssistantId: '12',
};

beforeEach(() => { delete process.env.AGENT_URL; });
afterEach(() => { jest.clearAllMocks(); mockForms.length = 0; });

describe('runChannelTurn', () => {
  it('форма: файлы, промпт, история, продукты, инструменты, Taler ID', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'delta', text: 'Готово' }, { type: 'done', usage: USAGE, turnCostUsd: 0.1 }]) });
    const svc = makeService();
    await svc.runChannelTurn({
      ...base,
      files: [{ name: 'brief.pdf', buffer: Buffer.from('%PDF'), contentType: 'application/pdf' }],
      products: { products_token: 'p', products_mcp_url: 'https://my.linkeon.io/webhook/mcp/products' },
      talerid: { token: 't', mcpUrl: 'https://api.talerid.io/mcp' },
    });
    const parts = mockForms[0].parts;
    const field = (k: string) => parts.filter(([n]) => n === k).map(([, v]) => v);
    expect(parts[0][0]).toBe('files');
    expect(parts[0][2]).toEqual({ filename: 'brief.pdf', contentType: 'application/pdf' });
    expect(field('message')).toEqual(['сделай таблицу']);
    expect(field('sessionId')).toEqual(['tg_7_12_ru']);
    expect(field('systemPrompt')).toEqual(['Персона']);
    expect(field('history')).toEqual(['USER: привет']);
    expect(field('products_token')).toEqual(['p']);
    expect(field('linkeon_token')).toEqual(['tok']);
    expect(field('fs_key')).toEqual(['a'.repeat(32)]);
    expect(field('talerid_token')).toEqual(['t']);
  });

  it('текст, файлы хода адресом релея (хранилища нет), стоимость хода, не сессии', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'delta', text: 'Таблица готова.' },
      { type: 'done', usage: USAGE, costUsd: 6.21, turnCostUsd: 0.1, outputFiles: [{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }] },
    ]) });
    const r = await makeService().runChannelTurn(base);
    expect(r.failed).toBe(false);
    expect(r.text).toBe('Таблица готова.');
    expect(r.files).toEqual([{ name: 'plan.xlsx', url: 'https://r.linkeon.io/files/abc/plan.xlsx' }]);
    expect(r.tokens).toBe(Math.ceil(0.1 * SEAT_TOKENS_PER_USD));
  });

  it('кириллица на границе кусков потока — без «�»', async () => {
    const line = Buffer.from(`data: ${JSON.stringify({ type: 'delta', text: 'Привет' })}\n`);
    // Режем посреди двух байтов буквы «и».
    const cut = line.indexOf(Buffer.from('и')) + 1;
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      line.subarray(0, cut),
      line.subarray(cut),
      { type: 'done', usage: USAGE, turnCostUsd: 0.01 },
    ]) });
    const r = await makeService().runChannelTurn(base);
    expect(r.text).toBe('Привет');
  });

  it('файлы со странными именами — по индексу, ни один не теряется', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'delta', text: 'Вот.' },
      { type: 'done', usage: USAGE, turnCostUsd: 0.01, outputFiles: [
        { name: 'x](y.txt', url: '/files/abc/x](y.txt' },
        { name: 'a\nb.txt', url: '/files/abc/ab.txt' },
      ] },
    ]) });
    const r = await makeService().runChannelTurn(base);
    expect(r.files).toEqual([
      { name: 'x](y.txt', url: 'https://r.linkeon.io/files/abc/x](y.txt' },
      { name: 'a\nb.txt', url: 'https://r.linkeon.io/files/abc/ab.txt' },
    ]);
  });

  it('копия в хранилище — адрес копии; не скопированный файл — адрес релея', async () => {
    const STORED = 'https://my.linkeon.io/webhook/chat-files/k1/plan.xlsx';
    const store = { persist: jest.fn(async (urls: string[]) => new Map([[urls[0], STORED]])) };
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'done', usage: USAGE, turnCostUsd: 0.01, outputFiles: [
        { name: 'plan.xlsx', url: '/files/abc/plan.xlsx' },
        { name: 'b.csv', url: '/files/abc/b.csv' },
      ] },
    ]) });
    const r = await makeService(store).runChannelTurn(base);
    expect(store.persist).toHaveBeenCalledWith(
      ['https://r.linkeon.io/files/abc/plan.xlsx', 'https://r.linkeon.io/files/abc/b.csv'],
      expect.objectContaining({ userId: 'u1' }),
    );
    expect(r.files).toEqual([
      { name: 'plan.xlsx', url: STORED },
      { name: 'b.csv', url: 'https://r.linkeon.io/files/abc/b.csv' },
    ]);
  });

  it('шаг работы — в onTool с аргументами', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'tool', tool: 'Write', input: 'plan.xlsx' },
      { type: 'delta', text: 'ок' },
      { type: 'done', usage: USAGE, turnCostUsd: 0.01 },
    ]) });
    const onTool = jest.fn();
    await makeService().runChannelTurn({ ...base, onTool });
    expect(onTool).toHaveBeenCalledWith('Write', 'plan.xlsx');
  });

  it('общий разговор: ход виден кабинету, пока идёт, и снимается после', async () => {
    let seenDuring = false;
    const svc = makeService();
    (axios.post as jest.Mock).mockImplementation(async () => {
      seenDuring = svc.getActiveTurn('u1', '12').active;
      return { data: sseStream([{ type: 'delta', text: 'ок' }, { type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) };
    });
    await svc.runChannelTurn({ ...base, conversationAssistantId: '12' });
    expect(seenDuring).toBe(true);
    expect(svc.getActiveTurn('u1', '12').active).toBe(false);
  });

  it('группа (без общего разговора) кабинет не трогает', async () => {
    const svc = makeService();
    let seen = true;
    (axios.post as jest.Mock).mockImplementation(async () => {
      seen = svc.getActiveTurn('u1', '12').active;
      return { data: sseStream([{ type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) };
    });
    await svc.runChannelTurn(base);
    expect(seen).toBe(false);
  });

  it('сессия уже занята запросом к релею — RelaySessionBusyError, релей не зовётся', async () => {
    const svc = makeService();
    svc.beginRelayRun('tg_7_12_ru');
    await expect(svc.runChannelTurn(base)).rejects.toBeInstanceOf(RelaySessionBusyError);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('общий разговор занят ходом кабинета (до релея он ещё не дошёл) — RelaySessionBusyError', async () => {
    const svc = makeService();
    svc.beginUploadTurn('u1', '12');
    await expect(svc.runChannelTurn({ ...base, conversationAssistantId: '12' })).rejects.toBeInstanceOf(RelaySessionBusyError);
    expect(axios.post).not.toHaveBeenCalled();
    // Чужую метку кабинета отказ не снимает.
    expect(svc.getActiveTurn('u1', '12').active).toBe(true);
  });

  it('сбой потока — бросает, метки хода сняты', async () => {
    const svc = makeService();
    (axios.post as jest.Mock).mockImplementation(async () => {
      const s = new Readable({ read() {} });
      process.nextTick(() => s.destroy(new Error('socket hang up')));
      return { data: s };
    });
    await expect(svc.runChannelTurn({ ...base, conversationAssistantId: '12' })).rejects.toThrow('socket hang up');
    expect(svc.getActiveTurn('u1', '12').active).toBe(false);
    expect(svc.getActiveStreamCount()).toBe(0);
    expect(await svc.waitConversationIdle('tg_7_12_ru', 'u1', '12', 0, async () => {})).toBe(true);
  });

  it('шлагбаум выката до конца бюджета — failed без текста и без списания', async () => {
    const svc = makeService();
    jest.spyOn(svc, 'postRelayTurn').mockRejectedValue(new RelayDrainingError(false, 3));
    const r = await svc.runChannelTurn(base);
    expect(r.failed).toBe(true);
    expect(r.failReason).toBe('relay_draining');
    expect(r.text).toBe('');
    expect(r.tokens).toBe(0);
  });

  it('поток без done — failed: ответ мог оборваться', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'delta', text: 'обрыв' }]) });
    const r = await makeService().runChannelTurn(base);
    expect(r.failed).toBe(true);
    expect(r.failReason).toBe('no_done');
    expect(r.tokens).toBe(0);
  });
});

describe('waitConversationIdle', () => {
  it('разговор свободен — сразу true, без ожидания', async () => {
    const sleep = jest.fn(async () => {});
    expect(await makeService().waitConversationIdle('s', 'u1', '12', 60_000, sleep)).toBe(true);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('ждёт, пока кабинет закончит ход', async () => {
    const svc = makeService();
    const mark = svc.beginUploadTurn('u1', '12');
    const sleep = jest.fn(async () => { svc.endUploadTurn('u1', '12', mark); });
    expect(await svc.waitConversationIdle('s', 'u1', '12', 60_000, sleep)).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('не дождался — false', async () => {
    const svc = makeService();
    svc.beginRelayRun('s');
    expect(await svc.waitConversationIdle('s', 'u1', '12', 0, async () => {})).toBe(false);
  });
});
