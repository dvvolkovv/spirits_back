import { Readable } from 'stream';
import axios from 'axios';
import * as jwt from 'jsonwebtoken';
import { CHANNEL_TURN_DEADLINE_MS, ChatService, RelaySessionBusyError } from './chat.service';
import { RelayDrainingError } from './relay-drain-retry';
import { SEAT_TOKENS_PER_USD } from '../common/billing-rates';
import { LINKEON_TOOL_TOKEN_TYPE, signLinkeonToolToken } from '../mcp/linkeon-tool.token';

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

/** Строка потока релея. */
const sse = (ev: any) => `data: ${JSON.stringify(ev)}\n`;

/** Поток релея: событие — строкой `data: {json}\n`, Buffer — как есть (куски посреди символа). */
function sseStream(events: any[]): Readable {
  const s = new Readable({ read() {} });
  process.nextTick(() => {
    for (const ev of events) s.push(Buffer.isBuffer(ev) ? ev : sse(ev));
    s.push(null);
  });
  return s;
}

/**
 * Поток, который обрывается без `end`: события уходят, а на следующем круге
 * цикла поток разрушается — с ошибкой или без (тогда только `close`).
 */
function brokenStream(events: any[], err?: Error): Readable {
  const s = new Readable({ read() {} });
  process.nextTick(() => {
    for (const ev of events) s.push(sse(ev));
    setImmediate(() => s.destroy(err));
  });
  return s;
}

/** Даёт ходу дойти до чтения потока: промисы и nextTick без настоящего ожидания. */
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

function makeService(opts: {
  store?: { persist: jest.Mock };
  llmProvider?: { route: jest.Mock };
  pg?: { query: jest.Mock };
} = {}) {
  const pg = opts.pg ?? { query: jest.fn(async () => ({ rows: [] })) };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  return new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    // chatFiles, costGrowth, productActions, llmProvider — по позиции конструктора.
    opts.store as any, undefined, undefined, opts.llmProvider as any,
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

  it('модель от вызывающего — своего выбора нет: проверка согласия у него последний await перед отправкой', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) });
    const llmProvider = { route: jest.fn(async () => ({ provider: 'qwen', choice: 'user' })) };
    await makeService({ llmProvider }).runChannelTurn({ ...base, provider: 'kimi' });
    expect(llmProvider.route).not.toHaveBeenCalled();
    const provider = mockForms[0].parts.filter(([n]) => n === 'provider').map(([, v]) => v);
    expect(provider).toEqual(['kimi']);
  });

  it('модели от вызывающего нет (группа) — выбирает сам, как веб-ход', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) });
    const llmProvider = { route: jest.fn(async () => ({ provider: 'qwen', choice: 'user' })) };
    await makeService({ llmProvider }).runChannelTurn(base);
    expect(llmProvider.route).toHaveBeenCalledWith('u1');
    const provider = mockForms[0].parts.filter(([n]) => n === 'provider').map(([, v]) => v);
    expect(provider).toEqual(['qwen']);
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

  // Задача 23: видео хода — по метке хода (video_jobs.chat_turn_id, её пишет
  // generate_video из токена инструментов), а не по владельцу и времени: ходы
  // разных групп одного владельца, его веб-ход и форма видео пишут тот же user_id.
  // Метка поиска — из того же подписанного токена, что ушёл релею: разойтись
  // с меткой задания она не может.
  describe('видео хода — по метке хода из токена', () => {
    const JOB = '0b8c3f2e-1111-4222-8333-944445555666';
    const TURN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const pgWithJob = () => ({
      query: jest.fn(async (sql: string, _params?: any[]) => (/FROM video_jobs/.test(sql) ? { rows: [{ id: JOB }] } : { rows: [] })),
    });
    const videoCalls = (pg: { query: jest.Mock }) => pg.query.mock.calls.filter(([sql]) => /FROM video_jobs/.test(String(sql))) as any[][];
    /** Ход с настоящим токеном инструментов: с меткой или без. Подписывается в тесте — под его часами. */
    const turnWith = (turn?: string) => ({
      ...base,
      linkeon: { ...LINKEON, linkeon_token: signLinkeonToolToken('u1', { channel: 'telegram', scope: 'full', ...(turn ? { turn } : {}) }) },
    });

    it('метка в токене — задания этого хода в videoJobIds; меткам в тексте не верим', async () => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
        // Метку модель скопировала из общей с вебом истории — это старый ролик.
        { type: 'delta', text: 'Ролик в работе. [VIDEO_JOB:11111111-2222-4333-8444-555555555555]' },
        { type: 'done', usage: USAGE, turnCostUsd: 0.01 },
      ]) });
      const pg = pgWithJob();
      const r = await makeService({ pg }).runChannelTurn(turnWith(TURN));
      expect(r.failed).toBe(false);
      expect(r.videoJobIds).toEqual([JOB]);
      const calls = videoCalls(pg);
      expect(calls).toHaveLength(1);
      expect(String(calls[0][0])).toMatch(/WHERE user_id = \$1 AND chat_turn_id = \$2\s+ORDER BY created_at/);
      // По времени больше не ищем: это и было источником утечки между группами.
      expect(String(calls[0][0])).not.toMatch(/created_at >=/);
      expect(calls[0][1]).toEqual(['u1', TURN]);
    });

    // Видео оплачено при создании задания и рендерится — придёт и у упавшего хода.
    it.each([
      ['done.failed (max_turns)', [{ type: 'delta', text: 'Начал' }, { type: 'done', failed: true, failReason: 'max_turns', usage: USAGE, turnCostUsd: 0.5 }], 'max_turns'],
      ['поток без done', [{ type: 'delta', text: 'Начал' }], 'no_done'],
    ])('упавший ход (%s) — видео по метке тоже в videoJobIds', async (_label, events, reason) => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream(events as any[]) });
      const pg = pgWithJob();
      const r = await makeService({ pg }).runChannelTurn(turnWith(TURN));
      expect(r).toMatchObject({ failed: true, failReason: reason, tokens: 0, videoJobIds: [JOB] });
      expect(videoCalls(pg)).toHaveLength(1);
      expect(videoCalls(pg)[0][1]).toEqual(['u1', TURN]);
    });

    // Метку разбирают в начале хода. Токен со сроком в минуту к дедлайну
    // (CHANNEL_TURN_DEADLINE_MS) уже просрочен: разбор в конце не нашёл бы
    // метки. У токена Telegram срок длиннее потолка хода — на нём этого не
    // видно; веб-срок (30 минут) длиннее потолка в 28 минут — тоже.
    it('упавший ход (deadline) — видео по метке тоже в videoJobIds', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const s = new Readable({ read() {} });
        process.nextTick(() => s.push(sse({ type: 'delta', text: 'думаю' })));
        (axios.post as jest.Mock).mockResolvedValue({ data: s });
        const pg = pgWithJob();
        const minuteToken = jwt.sign(
          { userId: 'u1', type: LINKEON_TOOL_TOKEN_TYPE, turn: TURN },
          process.env.JWT_SECRET || 'default_secret_change_me',
          { expiresIn: 60 },
        );
        const shortLived = { ...base, linkeon: { ...LINKEON, linkeon_token: minuteToken } };
        const turn = makeService({ pg }).runChannelTurn(shortLived);
        await flush();
        jest.advanceTimersByTime(CHANNEL_TURN_DEADLINE_MS);
        const r = await turn;
        expect(r).toMatchObject({ failed: true, failReason: 'deadline', tokens: 0, videoJobIds: [JOB] });
        expect(videoCalls(pg)).toHaveLength(1);
        expect(videoCalls(pg)[0][1]).toEqual(['u1', TURN]);
      } finally {
        jest.useRealTimers();
      }
    });

    // Шлагбаум выката: релей ход не запускал — generate_video не звался.
    it.each([
      ['relay_draining', false],
      ['relay_superseded', true],
    ])('%s — к video_jobs не ходим', async (reason, superseded) => {
      const pg = pgWithJob();
      const svc = makeService({ pg });
      jest.spyOn(svc, 'postRelayTurn').mockRejectedValue(new RelayDrainingError(superseded as boolean, 3));
      const r = await svc.runChannelTurn(turnWith(TURN));
      expect(r).toMatchObject({ failed: true, failReason: reason, videoJobIds: [] });
      expect(videoCalls(pg)).toHaveLength(0);
    });

    it.each([
      ['удачный', [{ type: 'delta', text: 'Готово' }, { type: 'done', usage: USAGE, turnCostUsd: 0.01 }]],
      ['упавший', [{ type: 'done', failed: true, failReason: 'max_turns', usage: USAGE, turnCostUsd: 0.5 }]],
    ])('токен без метки (веб, гость), ход %s — videoJobIds пуст, video_jobs не спрашиваем', async (_label, events) => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream(events as any[]) });
      const pg = pgWithJob();
      const r = await makeService({ pg }).runChannelTurn(turnWith());
      expect(r.videoJobIds).toEqual([]);
      expect(videoCalls(pg)).toHaveLength(0);
    });

    // Один источник метки: поле вызывающего, буде кто передаст, ничего не значит.
    it('метка только из токена: поле turnId в параметрах не читается', async () => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) });
      const pg = pgWithJob();
      const r = await makeService({ pg }).runChannelTurn({ ...turnWith(), turnId: TURN } as any);
      expect(r.videoJobIds).toEqual([]);
      expect(videoCalls(pg)).toHaveLength(0);
    });

    it('неразборчивый токен — без метки: ход не падает, видео не ищется', async () => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'delta', text: 'Готово' }, { type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) });
      const pg = pgWithJob();
      const r = await makeService({ pg }).runChannelTurn(base);
      expect(r).toMatchObject({ failed: false, text: 'Готово', videoJobIds: [] });
      expect(videoCalls(pg)).toHaveLength(0);
    });

    it('сбой запроса к video_jobs — ход не падает, videoJobIds пуст, предупреждение в журнал', async () => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
        { type: 'delta', text: 'Готово' },
        { type: 'done', usage: USAGE, turnCostUsd: 0.01 },
      ]) });
      const pg = { query: jest.fn(async (sql: string) => {
        if (/FROM video_jobs/.test(sql)) throw new Error('connection reset');
        return { rows: [] };
      }) };
      const svc = makeService({ pg });
      const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      const r = await svc.runChannelTurn(turnWith(TURN));
      expect(r).toMatchObject({ failed: false, text: expect.stringContaining('Готово'), videoJobIds: [] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
    });

    it('ход ищет видео через videoJobsForTurn — с меткой из токена', async () => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
        { type: 'delta', text: 'Готово' },
        { type: 'done', usage: USAGE, turnCostUsd: 0.01 },
      ]) });
      const svc = makeService();
      const lookup = jest.spyOn(svc, 'videoJobsForTurn').mockResolvedValue([JOB]);
      const r = await svc.runChannelTurn(turnWith(TURN));
      expect(lookup).toHaveBeenCalledWith('u1', TURN);
      expect(r.videoJobIds).toEqual([JOB]);
    });

    // Обрыв потока до done — runChannelTurn бросает, а ролик, заказанный до
    // обрыва, оплачен и рендерится. Вызывающий (задача 16) ищет его этим
    // методом в catch хода по той же метке.
    describe('videoJobsForTurn — отдельно от хода', () => {
      it('с меткой — задания по владельцу и метке', async () => {
        const pg = pgWithJob();
        await expect(makeService({ pg }).videoJobsForTurn('u1', TURN)).resolves.toEqual([JOB]);
        const calls = videoCalls(pg);
        expect(calls).toHaveLength(1);
        expect(String(calls[0][0])).toMatch(/WHERE user_id = \$1 AND chat_turn_id = \$2\s+ORDER BY created_at/);
        expect(calls[0][1]).toEqual(['u1', TURN]);
      });

      it.each([undefined, null, ''])('без метки (%p) — [] без запроса', async (turn) => {
        const pg = pgWithJob();
        await expect(makeService({ pg }).videoJobsForTurn('u1', turn as any)).resolves.toEqual([]);
        expect(pg.query).not.toHaveBeenCalled();
      });

      it('сбой запроса — [] и предупреждение, не бросает', async () => {
        const pg = { query: jest.fn(async () => { throw new Error('connection reset'); }) };
        const svc = makeService({ pg });
        const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
        await expect(svc.videoJobsForTurn('u1', TURN)).resolves.toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
      });
    });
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
    const r = await makeService({ store }).runChannelTurn(base);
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

  it('сбой потока до done — бросает свою ошибку, метки хода сняты', async () => {
    const svc = makeService();
    (axios.post as jest.Mock).mockImplementation(async () => ({
      data: brokenStream([{ type: 'delta', text: 'начало' }], new Error('socket hang up')),
    }));
    await expect(svc.runChannelTurn({ ...base, conversationAssistantId: '12' }))
      .rejects.toThrow(/^relay channel turn failed: Error$/);
    expect(svc.getActiveTurn('u1', '12').active).toBe(false);
    expect(svc.getActiveStreamCount()).toBe(0);
    expect(await svc.waitConversationIdle('tg_7_12_ru', 'u1', '12', 0, async () => {})).toBe(true);
  });

  it('сбой запроса к релею — наружу только вид ошибки: без секрета релея и токенов формы', async () => {
    const axiosErr: any = Object.assign(new Error('Request failed with status code 500'), {
      name: 'AxiosError',
      code: 'ERR_BAD_RESPONSE',
      isAxiosError: true,
      config: { headers: { 'X-Agent-Secret': 'relay-sekret' }, data: { linkeon_token: 'tok-secret' } },
      response: { status: 500 },
    });
    (axios.post as jest.Mock).mockRejectedValue(axiosErr);
    const svc = makeService();
    const err: any = await svc.runChannelTurn({ ...base, conversationAssistantId: '12' }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBe(axiosErr);
    expect(err.message).toBe('relay channel turn failed: AxiosError code=ERR_BAD_RESPONSE status=500');
    const dump = JSON.stringify({ message: err.message, stack: err.stack, ...err });
    expect(dump).not.toMatch(/relay-sekret|tok-secret|linkeon_token|X-Agent-Secret/);
    expect(svc.getActiveTurn('u1', '12').active).toBe(false);
    expect(svc.getActiveStreamCount()).toBe(0);
  });

  it('сбой потока после done — ход законченный: не бросает, ответ и стоимость на месте', async () => {
    (axios.post as jest.Mock).mockImplementation(async () => ({
      data: brokenStream(
        [{ type: 'delta', text: 'Готово' }, { type: 'done', usage: USAGE, turnCostUsd: 0.1 }],
        new Error('socket hang up'),
      ),
    }));
    const r = await makeService().runChannelTurn(base);
    expect(r).toMatchObject({ failed: false, text: 'Готово', tokens: Math.ceil(0.1 * SEAT_TOKENS_PER_USD) });
  });

  it('поток закрылся без end и без ошибки — failed no_done, ход не висит', async () => {
    (axios.post as jest.Mock).mockImplementation(async () => ({ data: brokenStream([{ type: 'delta', text: 'обрыв' }]) }));
    const r = await makeService().runChannelTurn(base);
    expect(r).toMatchObject({ failed: true, failReason: 'no_done', tokens: 0 });
  });

  describe('дедлайн хода', () => {
    // nextTick, setImmediate и микрозадачи — настоящие: на них живут потоки.
    beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); });
    afterEach(() => { jest.useRealTimers(); });

    it('поток завис (heartbeat без конца) — к сроку поток закрыт, failed deadline, метки сняты', async () => {
      const svc = makeService();
      const before = svc.getActiveStreamCount();
      const s = new Readable({ read() {} });
      process.nextTick(() => s.push(sse({ type: 'delta', text: 'думаю' })));
      (axios.post as jest.Mock).mockResolvedValue({ data: s });
      const turn = svc.runChannelTurn({ ...base, conversationAssistantId: '12' });
      await flush();
      jest.advanceTimersByTime(CHANNEL_TURN_DEADLINE_MS - 1);
      await flush();
      expect(s.destroyed).toBe(false);
      jest.advanceTimersByTime(1);
      const r = await turn;
      expect(r).toMatchObject({ failed: true, failReason: 'deadline', tokens: 0, usd: 0 });
      expect(s.destroyed).toBe(true);
      expect(svc.getActiveTurn('u1', '12').active).toBe(false);
      expect(svc.getActiveStreamCount()).toBe(before);
      expect(await svc.waitConversationIdle('tg_7_12_ru', 'u1', '12', 0, async () => {})).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('релей ответил уже после срока — поток закрывается сразу, failed deadline', async () => {
      const svc = makeService();
      let answer!: (v: any) => void;
      (axios.post as jest.Mock).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const turn = svc.runChannelTurn(base);
      await flush();
      jest.advanceTimersByTime(CHANNEL_TURN_DEADLINE_MS);
      const s = new Readable({ read() {} });
      answer({ data: s });
      const r = await turn;
      expect(r).toMatchObject({ failed: true, failReason: 'deadline', tokens: 0 });
      expect(s.destroyed).toBe(true);
      expect(svc.getActiveStreamCount()).toBe(0);
    });

    it('обычный ход таймер за собой снимает', async () => {
      (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'done', usage: USAGE, turnCostUsd: 0.01 }]) });
      await makeService().runChannelTurn(base);
      expect(jest.getTimerCount()).toBe(0);
    });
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

  it('отказ CLI текстом — failed cli_fatal_text: без текста и без списания', async () => {
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'delta', text: "You've hit your usage limit · resets 5pm (Europe/Moscow)" },
      { type: 'done', usage: USAGE, turnCostUsd: 0.1 },
    ]) });
    const r = await makeService().runChannelTurn(base);
    expect(r).toMatchObject({ failed: true, failReason: 'cli_fatal_text', text: '', tokens: 0, usd: 0, files: [] });
  });

  it('done.failed — 0 токенов, файлы хода не копируются', async () => {
    const store = { persist: jest.fn(async (urls: string[]) => new Map(urls.map((u) => [u, 'https://x/stored']))) };
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'delta', text: 'Начал таблицу' },
      { type: 'done', failed: true, failReason: 'max_turns', usage: USAGE, turnCostUsd: 0.5,
        outputFiles: [{ name: 'plan.xlsx', url: '/files/abc/plan.xlsx' }] },
    ]) });
    const svc = makeService({ store });
    const copy = jest.spyOn(svc, 'storeRelayLinks');
    const r = await svc.runChannelTurn(base);
    expect(r).toMatchObject({ failed: true, failReason: 'max_turns', tokens: 0, usd: 0, files: [] });
    expect(copy).not.toHaveBeenCalled();
    expect(store.persist).not.toHaveBeenCalled();
  });

  it('веб пре-эмптил ход посреди потока — Telegram failed, метки веба остались', async () => {
    const svc = makeService();
    let webTurn = 0;
    let webRelay = 0;
    (axios.post as jest.Mock).mockImplementation(async () => {
      const s = new Readable({ read() {} });
      process.nextTick(() => {
        // Человек написал в вебе, пока шёл ход лички: веб открыл свои метки.
        webTurn = svc.beginUploadTurn('u1', '12');
        webRelay = svc.beginRelayRun('tg_7_12_ru');
        s.push(sse({ type: 'delta', text: 'Начал' }));
        s.push(sse({ type: 'done', failed: true, failReason: 'preempted', usage: USAGE, turnCostUsd: 0.05 }));
        s.push(null);
      });
      return { data: s };
    });
    const r = await svc.runChannelTurn({ ...base, conversationAssistantId: '12' });
    expect(r).toMatchObject({ failed: true, failReason: 'preempted', tokens: 0, usd: 0 });
    // Свои метки ход Telegram снял, чужие — нет.
    expect(svc.getActiveTurn('u1', '12').active).toBe(true);
    expect(await svc.waitConversationIdle('tg_7_12_ru', 'u1', '12', 0, async () => {})).toBe(false);
    svc.endRelayRun('tg_7_12_ru', webRelay);
    svc.endUploadTurn('u1', '12', webTurn);
    expect(await svc.waitConversationIdle('tg_7_12_ru', 'u1', '12', 0, async () => {})).toBe(true);
  });

  it('ход запасной модели (fallback) — к списанию потолок аварийного хода', async () => {
    // Как в chat.fallback-turn-cap.spec.ts: запасная модель без кэша, формула
    // $2.00, своя медиана человека — 2352 токена.
    const OWN_MEDIAN = 2352;
    const pg = {
      query: jest.fn(async (sql: string) => (/percentile_cont/.test(sql) && /user_id = \$1/.test(sql)
        ? { rows: [{ med: OWN_MEDIAN, n: 12 }] }
        : { rows: [] })),
    };
    const noCache = { ...USAGE, input: 400_000, output: 0 };
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([
      { type: 'delta', text: 'Готово' },
      { type: 'done', usage: noCache, turnCostUsd: null, provider: 'kimi', fallback: true },
    ]) });
    const r = await makeService({ pg }).runChannelTurn(base);
    expect(r.failed).toBe(false);
    expect(r.tokens).toBe(OWN_MEDIAN);
    expect(Math.max(1, Math.ceil(2 * SEAT_TOKENS_PER_USD))).toBeGreaterThan(OWN_MEDIAN);
    expect(pg.query.mock.calls.some(([sql]) => /percentile_cont/.test(String(sql)))).toBe(true);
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
