import { Readable } from 'stream';
import axios from 'axios';
import { ChatService, SdkUsageTotals } from './chat.service';
import { ChatController } from './chat.controller';
import { SEAT_TOKENS_PER_USD } from '../common/billing-rates';

jest.mock('axios');
jest.mock('../common/telegram-alert', () => ({
  sendTelegramAlert: jest.fn(async () => {}),
  sendTelegramPayload: jest.fn(async () => {}),
}));

/**
 * Аварийный ход — не дороже обычного (бэклог b845f01a, решение владельца
 * 22.12.2026, fallback-turn-cap.ts).
 *
 * 14–15.12.2026 сутки ходы отвечала запасная модель: стоимости хода релей не
 * присылал, списание шло по формуле Opus без кэша — 19 280 токенов вместо
 * обычных ~2 350. Тут — все три точки, где ход релея превращается в списание:
 * веб-ход (streamUniversalAgent), ход с файлом (uploadAndChat →
 * persistUploadTurn) и ответ для звонка/бота (generateAgentReplyWithCharge).
 * Проверяется точка списания (INSERT INTO token_consumption_tasks) и то, что
 * человек видит в `end`: показанное и списанное расходиться не должны.
 */

const forUsd = (usd: number) => Math.max(1, Math.ceil(usd * SEAT_TOKENS_PER_USD));

/**
 * Ход запасной модели без кэша: весь контекст — полный вход.
 * 400 000 входа × $5/MTok = $2.00 формулы.
 */
const NO_CACHE_USAGE: SdkUsageTotals = {
  input: 400_000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0,
};
const FORMULA = forUsd(2);
/** Медиана обычных ходов человека. */
const OWN_MEDIAN = 2352;

const ANSWER = 'Готово, вот ответ.';

function sseStream(events: any[]): Readable {
  const s = new Readable({ read() {} });
  process.nextTick(() => {
    for (const ev of events) s.push(`data: ${JSON.stringify(ev)}\n`);
    s.push(null);
  });
  return s;
}

const realSetTimeout = global.setTimeout;
beforeAll(() => {
  (global as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => {
    const t: any = (realSetTimeout as any)(fn, ms, ...a);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
});
afterAll(() => { (global as any).setTimeout = realSetTimeout; });
afterEach(() => jest.clearAllMocks());

const AGENT = { id: 12, name: 'Роман', display_name: 'Роман', description: '', system_prompt: '', category: 'business' };

function makePg(own: { med: number | null; n: number } = { med: OWN_MEDIAN, n: 12 }) {
  const calls: { sql: string; params: any[] }[] = [];
  const query = jest.fn(async (sql: string, params: any[] = []) => {
    calls.push({ sql, params });
    if (/percentile_cont/.test(sql) && /user_id = \$1/.test(sql)) return { rows: [own] };
    if (/percentile_cont/.test(sql)) return { rows: [{ med: null, n: 0 }] };
    if (/SELECT tokens FROM ai_profiles_consolidated/.test(sql)) return { rows: [{ tokens: 1_000_000 }] };
    if (/FROM agents WHERE id/.test(sql)) return { rows: [AGENT] };
    if (/AS spent/.test(sql)) return { rows: [{ spent: 0 }] };
    return { rows: [] };
  });
  return { query, calls };
}

function makeService(pg: ReturnType<typeof makePg>): ChatService {
  const language = { resolveUserLanguage: jest.fn(async () => 'ru') };
  return new ChatService(
    pg as any, null as any, null as any, null as any, language as any,
    undefined, undefined, undefined, undefined,
  );
}

function chargedTokens(calls: { sql: string; params: any[] }[]): number | undefined {
  const row = calls.find((c) => /INSERT INTO token_consumption_tasks/.test(c.sql));
  if (!row) return undefined;
  const [, , , inputTokens, outputTokens] = row.params;
  return Number(inputTokens) + Number(outputTokens);
}

function capQueries(calls: { sql: string; params: any[] }[]) {
  return calls.filter((c) => /percentile_cont/.test(c.sql));
}

function makeRes() {
  const written: any[] = [];
  return {
    written,
    status: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
    write: jest.fn((s: string) => {
      for (const line of String(s).split('\n')) {
        const body = line.startsWith('data: ') ? line.slice(6) : line;
        try { written.push(JSON.parse(body)); } catch {}
      }
      return true;
    }),
    end: jest.fn(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  } as any;
}

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

describe('веб-ход: аварийный ход списывается не дороже обычного', () => {
  async function runWeb(pg: ReturnType<typeof makePg>, done: any) {
    const svc = makeService(pg);
    (axios.post as jest.Mock).mockResolvedValue({ data: sseStream([{ type: 'delta', text: ANSWER }, done]) });
    const res = makeRes();
    await (svc as any).streamUniversalAgent(
      'u1', 'привет', '12', '12', [], '', res, 'Роман', '', '', undefined, false, undefined,
    );
    await settle();
    return res;
  }

  it('fallback=true, формула выше медианы — списано и показано по медиане', async () => {
    const pg = makePg();
    const res = await runWeb(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null, provider: 'kimi', fallback: true });
    expect(FORMULA).toBeGreaterThan(OWN_MEDIAN);
    expect(chargedTokens(pg.calls)).toBe(OWN_MEDIAN);
    const end = res.written.find((w: any) => w.type === 'end');
    expect(end.usage.total).toBe(OWN_MEDIAN);
    // Потолок спрашивается один раз на ход: индикатор и списание ждут один промис.
    expect(capQueries(pg.calls).filter((c) => /user_id = \$1/.test(c.sql))).toHaveLength(1);
    // В метаданных списания — taken=cap: такие ходы в медиану не попадают.
    const task = pg.calls.find((c) => /INSERT INTO token_consumption_tasks/.test(c.sql))!;
    const meta = JSON.parse(task.params[task.params.length - 1]);
    expect(meta.taken).toBe('cap');
  });

  it('fallback=true, формула ниже медианы — по формуле', async () => {
    const pg = makePg({ med: 50_000, n: 12 });
    await runWeb(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null, provider: 'kimi', fallback: true });
    expect(chargedTokens(pg.calls)).toBe(FORMULA);
  });

  it('ход не аварийный (выбор пользователя, fallback=false) — по формуле, потолок не спрашивается', async () => {
    const pg = makePg();
    await runWeb(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null, provider: 'qwen', fallback: false });
    expect(chargedTokens(pg.calls)).toBe(FORMULA);
    expect(capQueries(pg.calls)).toHaveLength(0);
  });

  it('self-heal: пустой аварийный прогон, повтор ответил Claude — ход всё равно аварийный', async () => {
    // Usage обоих прогонов складывается, а первый — весь контекст полным
    // входом. Флаг последнего done (Claude) потолок бы снял (ревью 22.12.2026).
    const pg = makePg();
    const svc = makeService(pg);
    (axios.post as jest.Mock)
      .mockResolvedValueOnce({ data: sseStream([{ type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null, provider: 'kimi', fallback: true }]) })
      .mockResolvedValueOnce({ data: sseStream([{ type: 'delta', text: ANSWER }, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: 0.3, provider: 'claude', fallback: false }]) });
    const res = makeRes();
    await (svc as any).streamUniversalAgent(
      'u1', 'привет', '12', '12', [], '', res, 'Роман', '', '', undefined, false, undefined,
    );
    await settle();
    expect((axios.post as jest.Mock).mock.calls.length).toBe(2);
    expect(chargedTokens(pg.calls)).toBe(OWN_MEDIAN);
    const end = res.written.find((w: any) => w.type === 'end');
    expect(end.usage.total).toBe(OWN_MEDIAN);
  });

  it('обычный ход Claude — потолок не спрашивается', async () => {
    const pg = makePg();
    await runWeb(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: 0.3 });
    expect(chargedTokens(pg.calls)).toBe(forUsd(0.3));
    expect(capQueries(pg.calls)).toHaveLength(0);
  });
});

describe('ход с файлом: аварийный ход списывается не дороже обычного', () => {
  function makeReq() {
    return {
      headers: { authorization: 'Bearer token' },
      files: [{ originalname: 'scan.jpg', buffer: Buffer.from('x'), mimetype: 'image/jpeg', size: 1 }],
      body: { message: 'переведи', assistantId: '12' },
    } as any;
  }

  async function runUpload(pg: ReturnType<typeof makePg>, done: any) {
    const svc = makeService(pg);
    const jwtSvc = { verify: jest.fn(() => ({ type: 'access', userId: 'u1' })) };
    const ctrl = new ChatController(svc, jwtSvc as any, null as any, undefined);
    const post = jest.fn(async () => ({ data: sseStream([{ type: 'delta', text: ANSWER }, done]) }));
    (axios as any).default = { post };
    (axios as any).post = post;
    const res = makeRes();
    await ctrl.uploadAndChat(makeReq(), res);
    await settle();
    return res;
  }

  it('fallback=true — списано и показано по медиане', async () => {
    const pg = makePg();
    const res = await runUpload(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null, provider: 'kimi', fallback: true });
    expect(chargedTokens(pg.calls)).toBe(OWN_MEDIAN);
    const end = res.written.find((w: any) => w.type === 'end');
    expect(end.usage.total).toBe(OWN_MEDIAN);
  });

  it('fallback=false — по формуле', async () => {
    const pg = makePg();
    const res = await runUpload(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null });
    expect(chargedTokens(pg.calls)).toBe(FORMULA);
    const end = res.written.find((w: any) => w.type === 'end');
    expect(end.usage.total).toBe(FORMULA);
  });
});

describe('ответ для звонка и бота (generateAgentReplyWithCharge)', () => {
  function run(pg: ReturnType<typeof makePg>, done: any) {
    const svc = makeService(pg);
    (axios.post as jest.Mock).mockImplementation(async () => ({ data: sseStream([{ type: 'delta', text: ANSWER }, done]) }));
    return svc.generateAgentReplyWithCharge('u1', '12', 'итоги звонка', 'voice_summary_1');
  }

  it('fallback=true — к списанию медиана', async () => {
    const pg = makePg();
    const r = await run(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null, provider: 'kimi', fallback: true });
    expect(r.tokens).toBe(OWN_MEDIAN);
    expect(r.charge.taken).toBe('cap');
  });

  it('fallback=false — формула', async () => {
    const pg = makePg();
    const r = await run(pg, { type: 'done', usage: NO_CACHE_USAGE, turnCostUsd: null });
    expect(r.tokens).toBe(FORMULA);
    expect(capQueries(pg.calls)).toHaveLength(0);
  });
});
