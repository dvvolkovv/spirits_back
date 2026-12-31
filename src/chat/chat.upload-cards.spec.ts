import { Readable } from 'stream';
import axios from 'axios';
import { ChatService } from './chat.service';
import { ChatController } from './chat.controller';
import { RelayDrainingError } from './relay-drain-retry';
import { verifyProductToolToken } from '../products/product-tool.token';

jest.mock('axios');
jest.mock('../common/telegram-alert', () => ({ sendTelegramAlert: jest.fn(async () => {}) }));

/**
 * Карточки хода с ВЛОЖЕНИЯМИ (`POST /webhook/agent/upload-and-chat`).
 *
 * Тикет 5bc027b9-96d2-4799-8a13-3740c7173763 (30.12.2026): человек приложил
 * трек и попросил озвучить фразу. generate_speech отработал дважды, 2×1000
 * токенов списаны, ассистент оба раза написал «плеер появится в чате» — плеера
 * не было. Метки `{{audio:id=…}}`, `[VIDEO_JOB:…]`, `[CALENDAR_PROPOSAL:…]`
 * дописывал только streamUniversalAgent, а обработчик загрузки — отдельная
 * реализация стрима. С 25–26.10.2026, когда инструменты Linkeon заработали и на
 * этом пути, так потерялось всё: 2 озвучки, 6 видео (по 90 000 токенов, часть
 * человек заказал и оплатил второй раз) и 7 предложений календаря.
 *
 * Гоняется НАСТОЯЩИЙ uploadAndChat с замоканными axios/pg/res.
 */

const CLIP = '11111111-2222-4333-8444-555555555555';
const JOB = '22222222-2222-4333-8444-555555555555';
const PROPOSAL = '33333333-2222-4333-8444-555555555555';
const ACTION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OLD = 'ffffffff-1111-4ccc-8ddd-eeeeeeeeeeee';

const AUDIO_MARK = `{{audio:id=${CLIP}}}`;
const VIDEO_MARK = `[VIDEO_JOB:${JOB}]`;
const CALENDAR_MARK = `[CALENDAR_PROPOSAL:${PROPOSAL}]`;

interface RunOpts {
  events?: any[];
  clips?: string[];
  videos?: string[];
  proposals?: string[];
  /** Плата инструментов за ход: картинки с видео и озвучка — два запроса. */
  mediaSpent?: number;
  speechSpent?: number;
  actions?: { id: string }[];
  ui?: Record<string, boolean>;
  /** Обрыв потока после событий. */
  breakAfter?: boolean;
  drain?: 'superseded' | 'exhausted';
  /** Запросы карточек падают (нет таблицы, обрыв базы). */
  cardQueriesFail?: boolean;
}

const DEFAULT_EVENTS = [
  { type: 'delta', text: 'Озвучил, плеер в чате.' },
  { type: 'done', usage: { input: 0, output: 1000 }, costUsd: 0.1, turnCostUsd: 0.1 },
];

function sse(events: any[], breakAfter = false): Readable {
  const s = new Readable({ read() {} });
  process.nextTick(() => {
    for (const ev of events) s.push(`data: ${JSON.stringify(ev)}\n`);
    if (breakAfter) process.nextTick(() => s.emit('error', new Error('upstream dropped')));
    else s.push(null);
  });
  return s;
}

/** Поля multipart-запроса к релею (как в chat.service.product-actions-attach.spec.ts). */
function fieldsOf(fd: any): Record<string, string> {
  const boundary = fd.getBoundary();
  const out: Record<string, string> = {};
  for (const part of fd.getBuffer().toString('utf8').split(`--${boundary}`)) {
    const name = /name="([^"]+)"/.exec(part);
    const head = part.indexOf('\r\n\r\n');
    if (name && head >= 0) out[name[1]] = part.slice(head + 4).replace(/\r\n$/, '');
  }
  return out;
}

async function run(opts: RunOpts = {}) {
  const calls: { sql: string; params: any[] }[] = [];
  const idRows = (ids?: string[]) => {
    if (opts.cardQueriesFail) throw new Error('relation does not exist');
    return { rows: (ids ?? []).map((id) => ({ id })) };
  };
  const pg = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/SELECT tokens FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ tokens: 1_000_000 }] };
      // Стоимость — раньше выборки id: speech_clips и video_jobs есть в обоих запросах.
      if (/AS spent/.test(sql)) {
        return { rows: [{ spent: /FROM speech_clips/.test(sql) ? opts.speechSpent ?? 0 : opts.mediaSpent ?? 0 }] };
      }
      if (/SELECT id FROM video_jobs/.test(sql)) return idRows(opts.videos);
      if (/SELECT id FROM calendar_proposals/.test(sql)) return idRows(opts.proposals);
      if (/SELECT id FROM speech_clips/.test(sql)) return idRows(opts.clips);
      return { rows: [] };
    }),
  };
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  const svc = new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined,
  );
  const takeForTurn = jest.fn(async () => opts.actions ?? []);
  (svc as any).productActions = { takeForTurn };
  if (opts.drain) {
    jest.spyOn(svc, 'postRelayTurn').mockRejectedValue(new RelayDrainingError(opts.drain === 'superseded', 3, '503' as any));
  }
  const post = jest.fn(async (..._a: any[]) => ({ data: sse(opts.events ?? DEFAULT_EVENTS, opts.breakAfter) }));
  (axios as any).default = { post };
  (axios as any).post = post;

  const written: any[] = [];
  const res: any = {
    status: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
    write: jest.fn((s: string) => { try { written.push(JSON.parse(s)); } catch {} return true; }),
    end: jest.fn(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };
  const ctrl = new ChatController(
    svc, { verify: jest.fn(() => ({ type: 'access', userId: 'u1' })) } as any, null as any, undefined,
  );
  const startedAt = Date.now();
  await ctrl.uploadAndChat({
    headers: { authorization: 'Bearer token' },
    files: [{ originalname: 'track.mp3', buffer: Buffer.from('x'), mimetype: 'audio/mpeg', size: 1 }],
    body: { message: 'озвучь', assistantId: '12', ui: JSON.stringify({ cards: true, ...(opts.ui ?? {}) }) },
  } as any, res);
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));

  const streamed = written.filter((w) => w.type === 'item').map((w) => String(w.content)).join('');
  const end = written.find((w) => w.type === 'end');
  const saved = calls.find((c) => /INSERT INTO custom_chat_history/.test(c.sql) && /'ai'/.test(c.sql))?.params[2];
  const charge = calls.find((c) => /INSERT INTO token_consumption_tasks/.test(c.sql));
  return { written, streamed, end, saved: saved as string | undefined, charge, calls, takeForTurn, post, startedAt, res };
}

describe('uploadAndChat — карточки инструментов хода', () => {
  const OLD_SECRET = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'test-secret-for-upload-cards'; });
  afterAll(() => { process.env.JWT_SECRET = OLD_SECRET; });
  beforeEach(() => { jest.clearAllMocks(); delete process.env.AGENT_URL; });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['озвучка', { clips: [CLIP] }, AUDIO_MARK],
    ['видео', { videos: [JOB] }, VIDEO_MARK],
    ['предложение календаря', { proposals: [PROPOSAL] }, CALENDAR_MARK],
  ] as [string, RunOpts, string][])('%s: метка уходит в поток, в end и в историю', async (_n, opts, mark) => {
    const r = await run(opts);

    expect(r.streamed).toContain(mark);
    expect(r.end.content).toContain(mark);
    expect(r.saved).toContain(mark);
    expect(r.saved).toContain('Озвучил, плеер в чате.');
  });

  it('карточки ищутся у этого человека и с начала хода', async () => {
    const r = await run({ clips: [CLIP] });

    const q = r.calls.find((c) => /SELECT id FROM speech_clips/.test(c.sql))!;
    expect(q.params[0]).toBe('u1');
    expect(Date.parse(q.params[1])).toBeGreaterThanOrEqual(r.startedAt - 5);
  });

  it('метка, которую модель списала из истории, вырезается, а карточка хода остаётся', async () => {
    const r = await run({
      events: [{ type: 'delta', text: `Вот: {{audio:id=${OLD}}} [VIDEO_JOB:${OLD}]` }, { type: 'done' }],
      clips: [CLIP],
    });

    expect(r.end.content).not.toContain(OLD);
    expect(r.saved).not.toContain(OLD);
    expect(r.end.content).toContain(AUDIO_MARK);
  });

  it('метка модели, разрезанная по кускам потока, тоже вырезается', async () => {
    const r = await run({
      events: [
        { type: 'delta', text: 'Вот: {{audio:id=ffffffff-1111-' },
        { type: 'delta', text: '4ccc-8ddd-eeeeeeeeeeee}}' },
        { type: 'done' },
      ],
    });

    expect(r.end.content).not.toContain('audio:id');
    expect(r.saved).not.toContain('audio:id');
  });

  it('число под ответом включает плату инструментов, списание за ход — нет (её уже взял инструмент)', async () => {
    const plain = await run();
    const paid = await run({ clips: [CLIP], videos: [JOB], speechSpent: 1000, mediaSpent: 90_000 });

    expect(plain.end.usage.total).toBeGreaterThan(0);
    expect(paid.end.usage.total).toBe(plain.end.usage.total + 91_000);
    expect(paid.charge!.params.slice(3, 5)).toEqual(plain.charge!.params.slice(3, 5));
  });

  it('поток оборвался после действия — оплаченная карточка всё равно приходит', async () => {
    const r = await run({ events: [{ type: 'delta', text: 'Запускаю клип.' }], breakAfter: true, videos: [JOB] });

    expect(r.end.content).toContain('Запускаю клип.');
    expect(r.end.content).toContain(VIDEO_MARK);
    expect(r.saved).toContain(VIDEO_MARK);
  });

  it('поток оборвался без единого слова, а ролик заказан — текст ошибки и карточка, без списания за ход', async () => {
    const r = await run({ events: [], breakAfter: true, videos: [JOB], mediaSpent: 90_000 });

    expect(r.end.content).toContain(VIDEO_MARK);
    expect(r.end.content.replace(VIDEO_MARK, '').trim().length).toBeGreaterThan(10);
    expect(r.saved).toContain(VIDEO_MARK);
    expect(r.charge).toBeUndefined();
    expect(r.res.end).toHaveBeenCalled();
  });

  it('поток оборвался без слов и без карточек — прежний путь ошибки', async () => {
    const r = await run({ events: [], breakAfter: true });

    expect(r.end.usage.total).toBe(0);
    expect(r.end.content.length).toBeGreaterThan(10);
    expect(r.charge).toBeUndefined();
  });

  it.each(['superseded', 'exhausted'] as const)(
    'шлагбаум выката (%s): релей ход не запускал — чужие карточки не подбираются',
    async (drain) => {
      const r = await run({ drain, clips: [CLIP], videos: [JOB], proposals: [PROPOSAL], actions: [{ id: ACTION }], speechSpent: 1000 });

      expect(r.end.content).not.toMatch(/audio:id|VIDEO_JOB|CALENDAR_PROPOSAL|product-action/);
      expect(r.end.usage.total).toBe(0);
      expect(r.takeForTurn).not.toHaveBeenCalled();
    },
  );

  it('запросы карточек падают — ответ и история уходят как обычно', async () => {
    const r = await run({ clips: [CLIP], cardQueriesFail: true });

    expect(r.end.content).toBe('Озвучил, плеер в чате.');
    expect(r.saved).toBe('Озвучил, плеер в чате.');
  });
});

describe('uploadAndChat — карточка продукта', () => {
  const OLD_SECRET = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'test-secret-for-upload-cards'; });
  afterAll(() => { process.env.JWT_SECRET = OLD_SECRET; });
  beforeEach(() => { jest.clearAllMocks(); delete process.env.AGENT_URL; });

  it('карточка забирается по метке хода из токена инструмента и уходит в end и в историю', async () => {
    const r = await run({ actions: [{ id: ACTION }] });

    const claims = verifyProductToolToken(fieldsOf(r.post.mock.calls[0][1]).products_token);
    expect(claims.turn).toBeTruthy();
    expect(r.takeForTurn).toHaveBeenCalledWith('u1', claims.turn, expect.any(Date), 'web');
    const block = '```product-action\n{"id":"' + ACTION + '"}\n```';
    expect(r.end.content).toContain(block);
    expect(r.saved).toContain(block);
  });

  it('клиент без карточек — ссылка на кабинет, а не блок', async () => {
    const r = await run({ actions: [{ id: ACTION }], ui: { cards: false } });

    expect(r.end.content).not.toContain('```product-action');
    expect(r.end.content).toContain(`action=${ACTION}`);
  });
});
