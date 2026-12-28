import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as jwt from 'jsonwebtoken';
import { RelaySessionBusyError } from '../chat/chat.service';
import { relayFsKey } from '../chat/linkeon-relay-fields';
import { verifyLinkeonToolToken } from '../mcp/linkeon-tool.token';
import { verifyProductToolToken } from '../products/product-tool.token';
import { TgRelayTurnService, TgWebBusyError } from './tg-relay-turn.service';
import { TELEGRAM_GROUP_CALENDAR_NOTE, TELEGRAM_GUEST_NOTE, telegramPrivateNote } from './tg-relay-prompt';

const TELEGRAM_PRIVATE_NOTE = telegramPrivateNote(false);

const PRIVATE = { id: 'cfg-p', owner_user_id: 'u1', tg_chat_id: 777, preset_agent_id: '12' } as any;
const GROUP = { id: 'cfg-g', owner_user_id: 'u1', tg_chat_id: -100500, preset_agent_id: '12' } as any;
// Метка хода — uuid: токены инструментов кривую метку не выпускают.
const TURN = '0b8c3f2e-1111-4222-8333-944445555666';

const handoffOf = (over: Record<string, any> = {}) => ({
  baseSessionId: 'u1_12_ru', sessionId: 'u1_12_ru', systemPrompt: 'ВЕБ-ПЕРСОНА', history: 'хвост веба',
  uploadContext: 'память загрузок', products: { products_token: 'web', products_mcp_url: 'x' },
  linkeon: { linkeon_token: 'web', linkeon_mcp_url: 'x' }, profilingBlocks: {}, userLanguage: 'ru',
  ...over,
});

function make(opts: {
  idle?: boolean;
  /** Веб был занят, но ход дождался: sleep вызван, затем свободно. */
  waited?: boolean;
  claim?: boolean;
  legacyRows?: number;
  brief?: any;
  /** Заранее лежащие ключи tg_bot_settings (отметки хвоста). */
  preset?: Record<string, any>;
  tail?: { text: string; lastId: string | null };
  llm?: { route: jest.Mock };
  calendar?: 'on' | 'off';
  reminded?: Array<{ text: string; at: Date }>;
  /** Пояс владельца; null — не знаем. */
  tz?: string | null;
} = {}) {
  const chat = {
    buildUploadHandoff: jest.fn(async (_p: any): Promise<any> => handoffOf()),
    finalizeUploadHandoffForDispatch: jest.fn(async (_u: string, h: any) => ({ ...h, sessionId: 'u1_12_ru_p' })),
    waitConversationIdle: jest.fn(async (_s: string, _u: string, _a: string, _t: number, sleep: any) => {
      if (opts.idle === false) { await sleep(1); return false; }
      if (opts.waited) { await sleep(1); return true; }
      return true;
    }),
    runChannelTurn: jest.fn(async (_p: any): Promise<any> => ({
      text: 'Готово', failed: false, tokens: 720, usd: 0.1, files: [], videoJobIds: ['v-1'], durationMs: 5,
    })),
    saveChannelRow: jest.fn(async () => {}),
    taleridAgentFields: jest.fn(async () => ({ token: 'tid', mcpUrl: 'https://tid' })),
    videoJobsForTurn: jest.fn(async (_u: string, _t: string) => ['v-9']),
  };
  const router = {
    ownerLanguage: jest.fn(async () => 'ru'),
    pendingTail: jest.fn(async (_c: any, o: any) =>
      opts.tail ?? { text: o.names ? '[Вася]: сделай таблицу' : 'сделай таблицу', lastId: '42' }),
    privateAssistantId: jest.fn(async () => '12'),
    relayPersona: jest.fn(async () => ({ ref: '12', systemPrompt: 'Ты Роман.' })),
    ownerProfileForTurn: jest.fn(async () => 'Любит кофе.'),
    relayColdHistory: jest.fn(async () => 'USER: [Вася]: привет'),
    remindersSince: jest.fn(async (..._a: any[]) => opts.reminded ?? []),
    persistReminder: jest.fn(async (..._a: any[]) => {}),
    relayMissed: jest.fn(async (_c: any, _o: any) => ({ text: '', lastId: null as string | null })),
  };
  const store = new Map<string, any>([
    ...(opts.brief ? [['private_legacy:cfg-p', opts.brief] as [string, any]] : []),
    ...Object.entries(opts.preset ?? {}),
  ]);
  const settings = {
    mode: jest.fn(async () => 'on'),
    calendarMode: jest.fn(async () => opts.calendar ?? 'off'),
    claim: jest.fn(async (k: string, v: any) => {
      if (opts.claim === false || store.has(k)) return false;
      store.set(k, v); return true;
    }),
    getJson: jest.fn(async (k: string) => store.get(k) ?? null),
    setJson: jest.fn(async (k: string, v: any) => { store.set(k, v); }),
  };
  const pg = {
    query: jest.fn(async (sql: string, _params?: any[]): Promise<any> => {
      if (/INSERT INTO custom_chat_history/.test(sql)) return { rowCount: opts.legacyRows ?? 0, rows: [] };
      // Граница переноса — id последнего ответа бота; bigint из node-pg — строкой.
      if (/max\(id\)/.test(sql)) return { rows: [{ until_id: '1005' }] };
      if (/FROM tg_bot_messages/.test(sql)) return { rows: [{ role: 'user', content: 'идея про сад' }, { role: 'assistant', content: 'записал' }] };
      return { rows: [] };
    }),
  };
  const timezones = { forUser: jest.fn(async () => ({ tz: opts.tz ?? 'Asia/Yekaterinburg', known: !!opts.tz })) };
  const svc = new TgRelayTurnService(pg as any, settings as any, router as any, chat as any, opts.llm as any, timezones as any);
  return { svc, chat, router, settings, store, pg };
}

const input = (cfg: any, personal: boolean, extra: any = {}) => ({
  cfg, ownerFirstName: 'Дмитрий', personal, attachments: [], workspace: null, turn: TURN,
  onTool: jest.fn(), onWaitingWeb: jest.fn(), ...extra,
});

const turnParams = (chat: { runChannelTurn: jest.Mock }) => chat.runChannelTurn.mock.calls[0][0];

describe('TgRelayTurnService: личка — общий с вебом разговор', () => {
  it('сессия, персона и хвост — из handoff веба; заметка Telegram и реплики — в теле', async () => {
    const { svc, chat } = make();
    const out = await svc.generate(input(PRIVATE, true));
    const p = turnParams(chat);
    expect(chat.buildUploadHandoff).toHaveBeenCalledWith({ userId: 'u1', assistantId: '12' });
    expect(p.relaySid).toBe('u1_12_ru_p');
    expect(p.conversationAssistantId).toBe('12');
    expect(p.systemPrompt).toBe('ВЕБ-ПЕРСОНА');
    expect(p.history).toBe('хвост веба');
    expect(p.message).toContain('память загрузок');
    expect(p.message).toContain(TELEGRAM_PRIVATE_NOTE);
    expect(p.message.endsWith('сделай таблицу')).toBe(true);
    expect(out.conversation).toEqual({ assistantId: '12' });
    // Веб не был занят — handoff один.
    expect(chat.buildUploadHandoff).toHaveBeenCalledTimes(1);
    expect(out.videoJobIds).toEqual(['v-1']);
    expect(out.text).toBe('Готово');
  });

  it('владелец: права full, продукты канала telegram без help, Taler ID есть, метка хода в обоих токенах', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, true));
    const p = turnParams(chat);
    expect(verifyLinkeonToolToken(p.linkeon.linkeon_token)).toMatchObject({ channel: 'telegram', scope: 'full', turn: TURN });
    const prod = verifyProductToolToken(p.products.products_token);
    expect(prod.channel).toBe('telegram');
    expect(prod.scope).toBeUndefined();
    expect(prod.turn).toBe(TURN);
    expect(p.talerid).toEqual({ token: 'tid', mcpUrl: 'https://tid' });
    expect(p.message).not.toContain(TELEGRAM_GUEST_NOTE);
  });

  it('пересланное (не личный ход): guest, продукты help, без Taler ID, честная строка о недоступном', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, false));
    const p = turnParams(chat);
    const claims = verifyLinkeonToolToken(p.linkeon.linkeon_token);
    expect(claims.scope).toBe('guest');
    expect(claims.turn).toBe(TURN);
    expect(verifyProductToolToken(p.products.products_token).scope).toBe('help');
    expect(p.talerid).toBeNull();
    expect(chat.taleridAgentFields).not.toHaveBeenCalled();
    expect(p.message).toContain(TELEGRAM_GUEST_NOTE);
    expect(p.message.endsWith('сделай таблицу')).toBe(true);
  });

  it('папка хода (fs_key) — от ключа сессии после последней проверки согласия', async () => {
    const prev = process.env.RELAY_FS_SALT;
    process.env.RELAY_FS_SALT = 'spec-salt';
    try {
      const { svc, chat } = make();
      await svc.generate(input(PRIVATE, true));
      const p = turnParams(chat);
      expect(p.linkeon.fs_key).toBe(relayFsKey('u1_12_ru_p'));
      expect(p.linkeon.fs_key).not.toBe(relayFsKey('u1_12_ru'));
    } finally {
      if (prev === undefined) delete process.env.RELAY_FS_SALT;
      else process.env.RELAY_FS_SALT = prev;
    }
  });

  it('реплика человека пишется в ленту веба после хода', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, true));
    expect(chat.saveChannelRow).toHaveBeenCalledWith('u1', '12', 'human', 'сделай таблицу', 'telegram');
    const runOrder = chat.runChannelTurn.mock.invocationCallOrder[0];
    const saveOrder = chat.saveChannelRow.mock.invocationCallOrder[0];
    expect(saveOrder).toBeGreaterThan(runOrder);
  });

  it('пустой хвост — ход идёт, пустая реплика в ленту не пишется', async () => {
    const { svc, chat } = make({ tail: { text: '', lastId: null } });
    await svc.generate(input(PRIVATE, true));
    expect(chat.runChannelTurn).toHaveBeenCalledTimes(1);
    expect(chat.saveChannelRow.mock.calls.some((c: any[]) => c[2] === 'human')).toBe(false);
  });

  it('упавший ход реплику в ленту не пишет: её подаст и запишет следующий ход', async () => {
    const { svc, chat } = make();
    chat.runChannelTurn.mockResolvedValueOnce({
      text: '', failed: true, failReason: 'x', tokens: 0, usd: 0, files: [], videoJobIds: [], durationMs: 1,
    });
    const out = await svc.generate(input(PRIVATE, true));
    expect(out.failed).toBe(true);
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
  });

  it('сбой записи реплики в ленту хода не роняет', async () => {
    const { svc, chat } = make();
    chat.saveChannelRow.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.generate(input(PRIVATE, true))).resolves.toMatchObject({ text: 'Готово' });
  });

  it('в вебе идёт ход и не кончился — TgWebBusyError, статус показан, ход не начат', async () => {
    const { svc, chat } = make({ idle: false });
    const i = input(PRIVATE, true);
    await expect(svc.generate(i)).rejects.toBeInstanceOf(TgWebBusyError);
    expect(i.onWaitingWeb).toHaveBeenCalledTimes(1);
    expect(chat.runChannelTurn).not.toHaveBeenCalled();
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
  });

  it('ждали веб-ход — handoff пересобран после ожидания, в ход ушёл второй (ассистента могли сменить)', async () => {
    const { svc, chat, router } = make({ waited: true });
    router.privateAssistantId.mockResolvedValueOnce('12').mockResolvedValueOnce('14');
    chat.buildUploadHandoff
      .mockResolvedValueOnce(handoffOf())
      .mockResolvedValueOnce(handoffOf({
        baseSessionId: 'u1_14_ru', sessionId: 'u1_14_ru', systemPrompt: 'ПЕРСОНА ПОСЛЕ', history: 'хвост после',
        uploadContext: 'загрузки того веб-хода',
      }));
    await svc.generate(input(PRIVATE, true));
    expect(chat.buildUploadHandoff).toHaveBeenCalledTimes(2);
    expect(chat.buildUploadHandoff.mock.calls[1][0]).toEqual({ userId: 'u1', assistantId: '14' });
    expect(chat.finalizeUploadHandoffForDispatch.mock.calls[0][1]).toMatchObject({ baseSessionId: 'u1_14_ru' });
    const p = turnParams(chat);
    expect(p.systemPrompt).toBe('ПЕРСОНА ПОСЛЕ');
    expect(p.history).toBe('хвост после');
    expect(p.message).toContain('загрузки того веб-хода');
    expect(p.message).not.toContain('память загрузок');
    expect(p.conversationAssistantId).toBe('14');
  });

  it('ждали веб-ход и дождались — onWebIdle после onWaitingWeb, ровно один раз', async () => {
    const { svc } = make({ waited: true });
    const order: string[] = [];
    const i = input(PRIVATE, true, {
      onWaitingWeb: jest.fn(() => order.push('waiting')),
      onWebIdle: jest.fn(() => order.push('idle')),
    });
    await svc.generate(i);
    expect(order).toEqual(['waiting', 'idle']);
  });

  it('не ждали — onWebIdle не зовётся; не дождались — тоже', async () => {
    const free = make();
    const i1 = input(PRIVATE, true, { onWebIdle: jest.fn() });
    await free.svc.generate(i1);
    expect(i1.onWebIdle).not.toHaveBeenCalled();
    const busy = make({ idle: false });
    const i2 = input(PRIVATE, true, { onWebIdle: jest.fn() });
    await expect(busy.svc.generate(i2)).rejects.toBeInstanceOf(TgWebBusyError);
    expect(i2.onWebIdle).not.toHaveBeenCalled();
  });

  it('бросающий onWebIdle ход не отменяет', async () => {
    const { svc, chat } = make({ waited: true });
    const i = input(PRIVATE, true, { onWebIdle: jest.fn(() => { throw new Error('telegram down'); }) });
    await expect(svc.generate(i)).resolves.toMatchObject({ text: 'Готово', failed: false });
    expect(i.onWebIdle).toHaveBeenCalledTimes(1);
    expect(chat.runChannelTurn).toHaveBeenCalledTimes(1);
  });

  it('бросающий onWaitingWeb ход не отменяет', async () => {
    const { svc, chat } = make({ waited: true });
    const i = input(PRIVATE, true, { onWaitingWeb: jest.fn(() => { throw new Error('telegram down'); }) });
    await expect(svc.generate(i)).resolves.toMatchObject({ text: 'Готово', failed: false });
    expect(i.onWaitingWeb).toHaveBeenCalledTimes(1);
    expect(chat.runChannelTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['RelaySessionBusyError', () => new RelaySessionBusyError('u1_12_ru_p')],
    ['сбой релея', () => new Error('relay channel turn failed: ECONNRESET')],
  ])('ход бросил (%s) — ошибка наружу; отметка не сдвинута, реплики в ленте нет, блок не подан', async (_n, err) => {
    const { svc, chat, store } = make({ legacyRows: 1, preset: { 'relay_tail:cfg-p': { lastId: '41' } } });
    const e = err();
    chat.runChannelTurn.mockRejectedValueOnce(e);
    await expect(svc.generate(input(PRIVATE, true))).rejects.toBe(e);
    expect(store.get('relay_tail:cfg-p')).toEqual({ lastId: '41' });
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
    expect(store.get('private_legacy:cfg-p').briefPending).toBe(true);
  });

  it('токены продуктов и Linkeon выпускаются после ожидания веб-хода', async () => {
    let now = Date.parse('2026-12-25T10:00:00.000Z');
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { svc, chat } = make();
      chat.waitConversationIdle.mockImplementationOnce(async () => { now += 25 * 60 * 1000; return true; });
      await svc.generate(input(PRIVATE, true));
      const p = turnParams(chat);
      const afterWait = Math.floor(now / 1000);
      expect((jwt.decode(p.products.products_token) as any).iat).toBe(afterWait);
      expect((jwt.decode(p.linkeon.linkeon_token) as any).iat).toBe(afterWait);
    } finally {
      spy.mockRestore();
    }
  });

  it('модель — до проверки согласия; проверка согласия — последней, сразу перед ходом', async () => {
    const llm = { route: jest.fn(async () => ({ provider: 'kimi', choice: 'user' })) };
    const { svc, chat } = make({ llm });
    await svc.generate(input(PRIVATE, true));
    const p = turnParams(chat);
    expect(llm.route).toHaveBeenCalledWith('u1');
    expect(p.provider).toBe('kimi');
    const fin = chat.finalizeUploadHandoffForDispatch.mock.invocationCallOrder[0];
    expect(fin).toBeGreaterThan(llm.route.mock.invocationCallOrder[0]);
    expect(fin).toBeGreaterThan(chat.taleridAgentFields.mock.invocationCallOrder[0]);
    // Между проверкой и отправкой — ни одного вызова зависимостей.
    expect(chat.runChannelTurn.mock.invocationCallOrder[0]).toBe(fin + 1);
  });

  it('без сервиса выбора модели — Claude', async () => {
    const { svc, chat } = make();
    await svc.generate(input(PRIVATE, true));
    expect(turnParams(chat).provider).toBe('claude');
  });
});

describe('TgRelayTurnService: перенос старой лички', () => {
  it('первый ход: ключ занят, строки до последнего ответа бота — в ленту, блок «до объединения» в теле', async () => {
    const { svc, chat, pg, store } = make({ legacyRows: 2 });
    await svc.generate(input(PRIVATE, true));
    const ins = pg.query.mock.calls.find(([s]: any[]) => /INSERT INTO custom_chat_history/.test(s));
    expect(ins[0]).toMatch(/'telegram'/);
    // Граница — по id, а не по времени: JS Date теряет микросекунды, и
    // created_at <= $5 отсёк бы сам граничный ответ бота.
    expect(ins[0]).toMatch(/m\.id <= \$5::bigint/);
    expect(ins[0]).not.toMatch(/created_at <= /);
    expect(ins[1][4]).toBe('1005');
    const sel = pg.query.mock.calls.find(([s]: any[]) => /SELECT role, content FROM tg_bot_messages/.test(s));
    expect(sel[0]).toMatch(/id <= \$2::bigint/);
    expect(sel[1]).toEqual(['cfg-p', '1005']);
    const p = turnParams(chat);
    expect(p.message).toMatch(/до объединения/);
    expect(p.message).toContain('идея про сад');
    expect(store.get('private_legacy:cfg-p')).toMatchObject({ briefPending: false, rows: 2, untilId: '1005' });
  });

  it('ключ занят другим ходом — ни переноса, ни блока', async () => {
    const { svc, chat, pg } = make({ claim: false });
    await svc.generate(input(PRIVATE, true));
    expect(pg.query.mock.calls.some(([s]: any[]) => /INSERT INTO custom_chat_history/.test(s))).toBe(false);
    expect(turnParams(chat).message).not.toMatch(/до объединения/);
  });

  it('уже перенесено и подано — ни переноса, ни блока', async () => {
    const { svc, chat, pg } = make({ brief: { state: 'done', briefPending: false } });
    await svc.generate(input(PRIVATE, true));
    expect(pg.query.mock.calls.some(([s]: any[]) => /INSERT INTO custom_chat_history/.test(s))).toBe(false);
    expect(turnParams(chat).message).not.toMatch(/до объединения/);
  });

  it('ход упал — блок остаётся к подаче', async () => {
    const { svc, chat, store } = make({ legacyRows: 1 });
    chat.runChannelTurn.mockResolvedValueOnce({
      text: '', failed: true, failReason: 'x', tokens: 0, usd: 0, files: [], videoJobIds: [], durationMs: 1,
    });
    await svc.generate(input(PRIVATE, true));
    expect(store.get('private_legacy:cfg-p').briefPending).toBe(true);
  });

  it('сбой записи отметок после хода не стоит готового ответа', async () => {
    const { svc, settings } = make({
      brief: { state: 'done', briefPending: true, untilId: '1005' },
    });
    settings.setJson.mockRejectedValue(new Error('db down'));
    const out = await svc.generate(input(PRIVATE, true));
    expect(out).toMatchObject({ text: 'Готово', failed: false });
    // И отметка «подано», и отметка хвоста пытались записаться — обе упали молча.
    expect(settings.setJson.mock.calls.map((c: any[]) => c[0])).toEqual(
      expect.arrayContaining(['private_legacy:cfg-p', 'relay_tail:cfg-p']),
    );
  });

  it('сбой чтения отметок — ход идёт без блока и без отметки хвоста', async () => {
    const { svc, chat, router, settings } = make({
      brief: { state: 'done', briefPending: true, untilId: '1005' },
    });
    settings.getJson.mockRejectedValue(new Error('db down'));
    await svc.generate(input(PRIVATE, true));
    expect(turnParams(chat).message).not.toMatch(/до объединения/);
    expect(router.pendingTail).toHaveBeenCalledWith(PRIVATE, { names: false, afterId: null });
  });
});

describe('TgRelayTurnService: отметка хвоста', () => {
  it('личка: отметка читается и уходит в pendingTail, после хода — новая', async () => {
    const { svc, router, store } = make({ preset: { 'relay_tail:cfg-p': { lastId: '41' } } });
    await svc.generate(input(PRIVATE, true));
    expect(router.pendingTail).toHaveBeenCalledWith(PRIVATE, { names: false, afterId: '41' });
    expect(store.get('relay_tail:cfg-p')).toEqual({ lastId: '42' });
  });

  it('группа: отметка — граница и хвоста, и холодной истории; после хода — новая', async () => {
    const { svc, router, store } = make({ preset: { 'relay_tail:cfg-g': { lastId: '41' } } });
    await svc.generate(input(GROUP, true));
    expect(router.pendingTail).toHaveBeenCalledWith(GROUP, { names: true, afterId: '41' });
    expect(router.relayColdHistory).toHaveBeenCalledWith(GROUP, { upToId: '41' });
    expect(store.get('relay_tail:cfg-g')).toEqual({ lastId: '42' });
  });

  it('упавший ход отметку не двигает', async () => {
    for (const cfg of [PRIVATE, GROUP]) {
      const key = `relay_tail:${cfg.id}`;
      const { svc, chat, store } = make({ preset: { [key]: { lastId: '41' } } });
      chat.runChannelTurn.mockResolvedValueOnce({
        text: '', failed: true, failReason: 'x', tokens: 0, usd: 0, files: [], videoJobIds: [], durationMs: 1,
      });
      await svc.generate(input(cfg, true));
      expect(store.get(key)).toEqual({ lastId: '41' });
    }
  });

  it('новых реплик нет (lastId null) — отметка не трогается', async () => {
    const { svc, settings } = make({ tail: { text: '', lastId: null } });
    await svc.generate(input(GROUP, true));
    expect(settings.setJson.mock.calls.some((c: any[]) => c[0] === 'relay_tail:cfg-g')).toBe(false);
  });

  it('ход группы бросил — отметка не сдвинута', async () => {
    const { svc, chat, store } = make({ preset: { 'relay_tail:cfg-g': { lastId: '41' } } });
    chat.runChannelTurn.mockRejectedValueOnce(new RelaySessionBusyError('tg_cfg-g_-100500_12_ru'));
    await expect(svc.generate(input(GROUP, true))).rejects.toBeInstanceOf(RelaySessionBusyError);
    expect(store.get('relay_tail:cfg-g')).toEqual({ lastId: '41' });
  });

  it('clearTailMark (ход ушёл старым путём) — следующий ход идёт без отметки', async () => {
    for (const cfg of [PRIVATE, GROUP]) {
      const { svc, router } = make({ preset: { [`relay_tail:${cfg.id}`]: { lastId: '41' } } });
      await svc.clearTailMark(cfg);
      await svc.generate(input(cfg, true));
      expect(router.pendingTail).toHaveBeenCalledWith(cfg, { names: cfg === GROUP, afterId: null });
      if (cfg === GROUP) expect(router.relayColdHistory).toHaveBeenCalledWith(cfg, { upToId: null });
    }
  });

  it('clearTailMark: отметки нет — ничего не пишет (зовётся после каждого хода старым путём)', async () => {
    const { svc, settings } = make();
    await svc.clearTailMark(GROUP);
    expect(settings.getJson).toHaveBeenCalledWith('relay_tail:cfg-g');
    expect(settings.setJson).not.toHaveBeenCalled();
    // Уже сброшенная (null) — тоже нет отметки.
    const cleared = make({ preset: { 'relay_tail:cfg-g': null } });
    await cleared.svc.clearTailMark(GROUP);
    expect(cleared.settings.setJson).not.toHaveBeenCalled();
  });

  it('clearTailMark: отметка есть — пишет null', async () => {
    const { svc, settings } = make({ preset: { 'relay_tail:cfg-g': { lastId: '41' } } });
    await svc.clearTailMark(GROUP);
    expect(settings.setJson).toHaveBeenCalledTimes(1);
    expect(settings.setJson).toHaveBeenCalledWith('relay_tail:cfg-g', null);
  });

  it('clearTailMark: сбой чтения или записи — предупреждение, не бросает', async () => {
    const read = make({ preset: { 'relay_tail:cfg-g': { lastId: '41' } } });
    read.settings.getJson.mockRejectedValueOnce(new Error('db down'));
    await expect(read.svc.clearTailMark(GROUP)).resolves.toBeUndefined();
    expect(read.settings.setJson).not.toHaveBeenCalled();
    const write = make({ preset: { 'relay_tail:cfg-g': { lastId: '41' } } });
    write.settings.setJson.mockRejectedValueOnce(new Error('db down'));
    await expect(write.svc.clearTailMark(GROUP)).resolves.toBeUndefined();
  });

  it('сбой записи отметки хода не роняет', async () => {
    const { svc, settings } = make();
    settings.setJson.mockRejectedValue(new Error('db down'));
    await expect(svc.generate(input(GROUP, true))).resolves.toMatchObject({ text: 'Готово', failed: false });
  });
});

describe('TgRelayTurnService: что видела сессия группы (relay_seen)', () => {
  const SEEN = 'relay_seen:tg_cfg-g_-100500_12_ru';

  it('границы блока — отметка сессии и общая отметка хвоста; после хода отметка сессии новая', async () => {
    const { svc, chat, router, store } = make({
      preset: { 'relay_tail:cfg-g': { lastId: '41' }, [SEEN]: { lastId: '30' } },
    });
    router.relayMissed.mockResolvedValueOnce({ text: 'USER: [Петя]: старое', lastId: '40' });
    await svc.generate(input(GROUP, true));
    expect(router.relayMissed).toHaveBeenCalledWith(GROUP, { afterId: '30', upToId: '41' });
    expect(turnParams(chat).message).toContain('USER: [Петя]: старое');
    expect(store.get(SEEN)).toEqual({ lastId: '42' });
  });

  it('первый ход сессии и ход сразу после своего — в базу за пропущенным не ходим', async () => {
    for (const preset of [{ 'relay_tail:cfg-g': { lastId: '41' } }, { 'relay_tail:cfg-g': { lastId: '41' }, [SEEN]: { lastId: '41' } }]) {
      const { svc, router } = make({ preset });
      await svc.generate(input(GROUP, true));
      expect(router.relayMissed).not.toHaveBeenCalled();
    }
  });

  it('новых реплик нет, а пропущенное подано — отметка сессии по пропущенному', async () => {
    const { svc, router, store } = make({
      preset: { 'relay_tail:cfg-g': { lastId: '41' }, [SEEN]: { lastId: '30' } }, tail: { text: '', lastId: null },
    });
    router.relayMissed.mockResolvedValueOnce({ text: 'USER: [Петя]: старое', lastId: '41' });
    await svc.generate(input(GROUP, true));
    expect(store.get(SEEN)).toEqual({ lastId: '41' });
  });

  it('сбой чтения пропущенного хода не роняет, отметка сессии остаётся — подаст следующий', async () => {
    const { svc, router, store } = make({
      preset: { 'relay_tail:cfg-g': { lastId: '41' }, [SEEN]: { lastId: '30' } },
    });
    router.relayMissed.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.generate(input(GROUP, true))).resolves.toMatchObject({ failed: false });
    expect(store.get(SEEN)).toEqual({ lastId: '30' });
  });

  it('личка отметки сессии не ведёт: её разговор общий с вебом', async () => {
    const { svc, router, store } = make();
    await svc.generate(input(PRIVATE, true));
    expect(router.relayMissed).not.toHaveBeenCalled();
    expect([...store.keys()].some((k) => k.startsWith('relay_seen:'))).toBe(false);
  });
});

describe('TgRelayTurnService: группа — своя сессия', () => {
  it('гостевой ключ tg_<id>_<ассистент>_<язык>_g, промпт группы, реплики с именами, без общего разговора', async () => {
    const { svc, chat } = make();
    const out = await svc.generate(input(GROUP, false));
    const p = turnParams(chat);
    expect(p.relaySid).toBe('tg_cfg-g_-100500_12_ru_g');
    expect(p.conversationAssistantId).toBeUndefined();
    expect(p.systemPrompt).toContain('Ты Роман.');
    expect(p.systemPrompt).toMatch(/Telegram-группе/);
    expect(p.history).toBe('USER: [Вася]: привет');
    expect(p.message).toContain('Дмитрий');
    expect(p.message).toContain('Любит кофе.');
    expect(p.message).toMatch(/\[Вася\]: сделай таблицу$/);
    expect(p.provider).toBeUndefined();
    expect(p.talerid).toBeNull();
    expect(chat.taleridAgentFields).not.toHaveBeenCalled();
    expect(out.conversation).toBeNull();
    expect(out.videoJobIds).toEqual(['v-1']);
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
    expect(chat.buildUploadHandoff).not.toHaveBeenCalled();
    expect(chat.finalizeUploadHandoffForDispatch).not.toHaveBeenCalled();
  });

  // Пока владелец один, ходы с личным копят в сессии и её папке сырые
  // результаты календаря, файлов, продуктов, Taler ID. Гостевой ход (в группе
  // заговорил посторонний) не должен её продолжать — своя сессия и своя папка.
  it('личный ход — прежний ключ; гостевой — ключ с _g, и папка хода (fs_key) от гостевого ключа', async () => {
    const prev = process.env.RELAY_FS_SALT;
    process.env.RELAY_FS_SALT = 'spec-salt';
    try {
      const own = make();
      await own.svc.generate(input(GROUP, true));
      const po = turnParams(own.chat);
      expect(po.relaySid).toBe('tg_cfg-g_-100500_12_ru');
      expect(po.linkeon.fs_key).toBe(relayFsKey('tg_cfg-g_-100500_12_ru'));

      const guest = make();
      await guest.svc.generate(input(GROUP, false));
      const pg = turnParams(guest.chat);
      expect(pg.relaySid).toBe('tg_cfg-g_-100500_12_ru_g');
      expect(pg.linkeon.fs_key).toBe(relayFsKey('tg_cfg-g_-100500_12_ru_g'));
      expect(pg.linkeon.fs_key).not.toBe(po.linkeon.fs_key);
    } finally {
      if (prev === undefined) delete process.env.RELAY_FS_SALT;
      else process.env.RELAY_FS_SALT = prev;
    }
  });

  it('посторонние в чате: guest, продукты help, честная строка о недоступном; метка хода в токене Linkeon', async () => {
    const { svc, chat } = make();
    await svc.generate(input(GROUP, false));
    const p = turnParams(chat);
    expect(verifyLinkeonToolToken(p.linkeon.linkeon_token)).toMatchObject({ channel: 'telegram', scope: 'guest', turn: TURN });
    expect(verifyProductToolToken(p.products.products_token).scope).toBe('help');
    expect(p.message).toContain(TELEGRAM_GUEST_NOTE);
    // Строка — в служебном блоке, до реплик людей.
    expect(p.message.indexOf(TELEGRAM_GUEST_NOTE)).toBeLessThan(p.message.indexOf('Новые сообщения в группе'));
  });

  it('владелец один в группе: full, без строки о недоступном, метка хода в обоих токенах', async () => {
    const { svc, chat } = make();
    await svc.generate(input(GROUP, true));
    const p = turnParams(chat);
    expect(verifyLinkeonToolToken(p.linkeon.linkeon_token)).toMatchObject({ channel: 'telegram', scope: 'full', turn: TURN });
    expect(verifyProductToolToken(p.products.products_token).turn).toBe(TURN);
    expect(p.message).not.toContain(TELEGRAM_GUEST_NOTE);
  });

  it('Taler ID — ходу с личным и в группе (владелец один), до хода; посторонние в чате — без него', async () => {
    const own = make();
    await own.svc.generate(input(GROUP, true));
    expect(own.chat.taleridAgentFields).toHaveBeenCalledWith('u1');
    expect(turnParams(own.chat).talerid).toEqual({ token: 'tid', mcpUrl: 'https://tid' });
    expect(own.chat.taleridAgentFields.mock.invocationCallOrder[0])
      .toBeLessThan(own.chat.runChannelTurn.mock.invocationCallOrder[0]);

    const guest = make();
    await guest.svc.generate(input(GROUP, false));
    expect(guest.chat.taleridAgentFields).not.toHaveBeenCalled();
    expect(turnParams(guest.chat).talerid).toBeNull();
  });
});

describe('TgRelayTurnService: не поместившиеся вложения — по имени в теле хода', () => {
  // Временные каталоги — за собой: диск тестовой ноды уже кончался.
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgturn-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const SKIPPED = 'Не приложены к этому ходу';
  const checkPlacement = (cfg: any, message: string) => {
    if (cfg === GROUP) expect(message.indexOf(SKIPPED)).toBeLessThan(message.indexOf('Новые сообщения в группе'));
    else expect(message.endsWith('сделай таблицу')).toBe(true);
  };

  it('11 вложений: 10 уходят файлами, имя 11-го — в теле хода, не в systemPrompt', async () => {
    const dir = tmp();
    const att = Array.from({ length: 11 }, (_, i) => {
      const f = path.join(dir, `doc${i}.txt`);
      fs.writeFileSync(f, 'x');
      return f;
    });
    for (const cfg of [PRIVATE, GROUP]) {
      const { svc, chat } = make();
      await svc.generate(input(cfg, true, { attachments: att }));
      const p = turnParams(chat);
      expect(p.files).toHaveLength(10);
      expect(p.files.map((f: any) => f.name)).not.toContain('doc10.txt');
      expect(p.message).toContain(`${SKIPPED}, слишком много или слишком большие: doc10.txt]`);
      expect(p.systemPrompt).not.toContain('doc10.txt');
      checkPlacement(cfg, p.message);
    }
  });

  it('файл больше 50 МБ — его имя в теле хода, мелкий уходит файлом', async () => {
    const dir = tmp();
    const huge = path.join(dir, 'video.mov');
    fs.writeFileSync(huge, '');
    fs.truncateSync(huge, 50 * 1024 * 1024 + 1);
    const small = path.join(dir, 'note.txt');
    fs.writeFileSync(small, 'n');
    for (const cfg of [PRIVATE, GROUP]) {
      const { svc, chat } = make();
      await svc.generate(input(cfg, true, { attachments: [huge, small] }));
      const p = turnParams(chat);
      expect(p.files.map((f: any) => f.name)).toEqual(['note.txt']);
      expect(p.message).toContain(`${SKIPPED}, слишком много или слишком большие: video.mov]`);
      checkPlacement(cfg, p.message);
    }
  });

  it('всё влезло — строки нет', async () => {
    const dir = tmp();
    const f = path.join(dir, 'a.pdf');
    fs.writeFileSync(f, 'a');
    for (const cfg of [PRIVATE, GROUP]) {
      const { svc, chat } = make();
      await svc.generate(input(cfg, true, { attachments: [f] }));
      const p = turnParams(chat);
      expect(p.files.map((x: any) => x.name)).toEqual(['a.pdf']);
      expect(p.message).not.toContain(SKIPPED);
    }
  });
});

describe('TgRelayTurnService: файлы папки чата — один раз на сессию релея', () => {
  // Релей держит загрузки в папке хода и после хода не удаляет, а в промпт
  // дописывает «User uploaded files: …»: папка, выгруженная каждым ходом,
  // выглядела бы для модели новыми файлами.
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tgws-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const filesOf = (chat: { runChannelTurn: jest.Mock }, n: number) =>
    chat.runChannelTurn.mock.calls[n][0].files.map((f: any) => f.name);
  const markOf = (dir: string, rel: string) => {
    const s = fs.statSync(path.join(dir, rel));
    return `${rel}|${s.size}|${Math.floor(s.mtimeMs)}`;
  };
  const FAILED_TURN = { text: '', failed: true, failReason: 'x', tokens: 0, usd: 0, files: [], videoJobIds: [], durationMs: 1 };

  it('второй ход той же сессии без новых вложений — папка не выгружается и не перечисляется', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, chat, store } = make();
    await svc.generate(input(GROUP, true, { workspace: ws }));
    await svc.generate(input(GROUP, true, { workspace: ws }));
    expect(filesOf(chat, 0)).toEqual(['a.txt']);
    expect(filesOf(chat, 1)).toEqual([]);
    expect(chat.runChannelTurn.mock.calls[1][0].message).not.toContain('Не приложены');
    expect(store.get('relay_ws:tg_cfg-g_-100500_12_ru')).toEqual({ sent: [markOf(ws, 'a.txt')] });
  });

  it('новый файл в папке после первого хода — уходит во втором, старый — нет', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, chat } = make();
    await svc.generate(input(GROUP, true, { workspace: ws }));
    fs.writeFileSync(path.join(ws, 'b.txt'), 'B');
    await svc.generate(input(GROUP, true, { workspace: ws }));
    expect(filesOf(chat, 1)).toEqual(['b.txt']);
  });

  it('вложение хода уходит всегда, даже если сессия его уже получила', async () => {
    const ws = tmp();
    const a = path.join(ws, 'a.txt');
    fs.writeFileSync(a, 'A');
    const { svc, chat } = make();
    await svc.generate(input(GROUP, true, { workspace: ws, attachments: [a] }));
    await svc.generate(input(GROUP, true, { workspace: ws }));
    await svc.generate(input(GROUP, true, { workspace: ws, attachments: [a] }));
    expect(filesOf(chat, 0)).toEqual(['a.txt']);
    expect(filesOf(chat, 1)).toEqual([]);
    expect(filesOf(chat, 2)).toEqual(['a.txt']);
  });

  it('упавший ход отметку не пишет — следующий ход шлёт папку снова', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, chat, store } = make();
    chat.runChannelTurn.mockResolvedValueOnce(FAILED_TURN);
    await svc.generate(input(GROUP, true, { workspace: ws }));
    expect(store.has('relay_ws:tg_cfg-g_-100500_12_ru')).toBe(false);
    await svc.generate(input(GROUP, true, { workspace: ws }));
    expect(filesOf(chat, 1)).toEqual(['a.txt']);
  });

  it('ход бросил — отметка не записана', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, chat, store } = make();
    chat.runChannelTurn.mockRejectedValueOnce(new Error('relay channel turn failed: ECONNRESET'));
    await expect(svc.generate(input(GROUP, true, { workspace: ws }))).rejects.toThrow('ECONNRESET');
    expect(store.has('relay_ws:tg_cfg-g_-100500_12_ru')).toBe(false);
  });

  it('другая сессия — гостевой ключ группы, другой ассистент лички — получает папку заново', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const g = make();
    await g.svc.generate(input(GROUP, true, { workspace: ws }));
    await g.svc.generate(input(GROUP, false, { workspace: ws }));
    expect(filesOf(g.chat, 1)).toEqual(['a.txt']);
    expect(g.store.get('relay_ws:tg_cfg-g_-100500_12_ru_g')).toEqual({ sent: [markOf(ws, 'a.txt')] });

    const p = make();
    p.router.privateAssistantId.mockResolvedValueOnce('12').mockResolvedValueOnce('14');
    p.chat.buildUploadHandoff.mockImplementation(async ({ assistantId }: any) => handoffOf({
      baseSessionId: `u1_${assistantId}_ru`, sessionId: `u1_${assistantId}_ru`,
    }));
    p.chat.finalizeUploadHandoffForDispatch.mockImplementation(async (_u: string, h: any) => h);
    await p.svc.generate(input(PRIVATE, true, { workspace: ws }));
    await p.svc.generate(input(PRIVATE, true, { workspace: ws }));
    expect(filesOf(p.chat, 0)).toEqual(['a.txt']);
    expect(filesOf(p.chat, 1)).toEqual(['a.txt']);
  });

  it('личка: второй ход той же сессии — папка не выгружается; отметка — под ключом, ушедшим в ход', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, chat, store } = make();
    // handoff и последняя проверка согласия дают один ключ — согласие не менялось.
    chat.buildUploadHandoff.mockImplementation(async () => handoffOf({ sessionId: 'u1_12_ru_p' }));
    await svc.generate(input(PRIVATE, true, { workspace: ws }));
    await svc.generate(input(PRIVATE, true, { workspace: ws }));
    expect(filesOf(chat, 0)).toEqual(['a.txt']);
    expect(filesOf(chat, 1)).toEqual([]);
    expect(store.get('relay_ws:u1_12_ru_p')).toEqual({ sent: [markOf(ws, 'a.txt')] });
  });

  it('личка: проверка согласия сменила ключ — отметка пишется под ключом, который ушёл в ход', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, store } = make();
    await svc.generate(input(PRIVATE, true, { workspace: ws }));
    expect(store.get('relay_ws:u1_12_ru_p')).toEqual({ sent: [markOf(ws, 'a.txt')] });
    expect(store.has('relay_ws:u1_12_ru')).toBe(false);
  });

  it('сбой чтения отметки — уходят только вложения хода; папка не уходит и не перечисляется', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'old.txt'), 'O');
    const a = path.join(ws, 'a.txt');
    fs.writeFileSync(a, 'A');
    for (const cfg of [PRIVATE, GROUP]) {
      const { svc, chat, settings, store } = make();
      const get = settings.getJson.getMockImplementation()!;
      settings.getJson.mockImplementation(async (k: string) => {
        if (k.startsWith('relay_ws:')) throw new Error('db down');
        return get(k);
      });
      await expect(svc.generate(input(cfg, true, { workspace: ws, attachments: [a] }))).resolves.toMatchObject({ failed: false });
      expect(filesOf(chat, 0)).toEqual(['a.txt']);
      expect(chat.runChannelTurn.mock.calls[0][0].message).not.toContain('old.txt');
      // Запись после хода — попытка; её сбой (здесь — чтение перед слиянием) ход не роняет.
      expect([...store.keys()].some((k) => k.startsWith('relay_ws:'))).toBe(false);
    }
  });

  it('сбой записи отметки ход не роняет', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const { svc, settings } = make();
    settings.setJson.mockRejectedValue(new Error('db down'));
    await expect(svc.generate(input(GROUP, true, { workspace: ws }))).resolves.toMatchObject({ text: 'Готово', failed: false });
  });

  it('в отметке — не больше 500 последних записей, новые в конце', async () => {
    const ws = tmp();
    fs.writeFileSync(path.join(ws, 'a.txt'), 'A');
    const old = Array.from({ length: 500 }, (_, i) => `gone${i}.txt|1|1`);
    const { svc, store } = make({ preset: { 'relay_ws:tg_cfg-g_-100500_12_ru': { sent: old } } });
    await svc.generate(input(GROUP, true, { workspace: ws }));
    const sent: string[] = store.get('relay_ws:tg_cfg-g_-100500_12_ru').sent;
    expect(sent).toHaveLength(500);
    expect(sent[sent.length - 1]).toBe(markOf(ws, 'a.txt'));
    expect(sent).not.toContain('gone0.txt|1|1');
    expect(sent[0]).toBe('gone1.txt|1|1');
  });
});

describe('routeFor', () => {
  it('по режиму настроек; режим — вместе с путём, одним чтением', async () => {
    const { svc, settings } = make();
    settings.mode.mockResolvedValueOnce('owner');
    expect(await svc.routeFor(false)).toEqual({ mode: 'owner', route: 'legacy' });
    settings.mode.mockResolvedValueOnce('owner');
    expect(await svc.routeFor(true)).toEqual({ mode: 'owner', route: 'relay' });
    settings.mode.mockResolvedValueOnce('off');
    expect(await svc.routeFor(true)).toEqual({ mode: 'off', route: 'legacy' });
    expect(settings.mode).toHaveBeenCalledTimes(3);
  });
});

describe('recordConversationReply — ответ лички в ленту веба', () => {
  const VID = '7d1e2c3b-aaaa-4bbb-8ccc-1234567890ab';
  const VID2 = '7d1e2c3b-bbbb-4ccc-8ddd-1234567890ab';

  it('текст и файлы — одной строкой ленты, файлы строками «Скачать»', async () => {
    const { svc, chat } = make();
    await svc.recordConversationReply(PRIVATE, '12', '**Готово**', [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }], 900, []);
    expect(chat.saveChannelRow).toHaveBeenCalledWith(
      'u1', '12', 'ai', '**Готово**\n\n[Скачать plan.xlsx](https://s3/plan.xlsx)', 'telegram', 900,
    );
  });

  it('только файл — пишется', async () => {
    const { svc, chat } = make();
    await svc.recordConversationReply(PRIVATE, '12', '', [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }], 900, []);
    expect(chat.saveChannelRow).toHaveBeenCalledTimes(1);
  });

  it('ни текста, ни файлов, ни видео (ход из одних инструментов) — в ленту ничего', async () => {
    const { svc, chat } = make();
    await svc.recordConversationReply(PRIVATE, '12', '  \n ', [], 900, []);
    expect(chat.saveChannelRow).not.toHaveBeenCalled();
  });

  // Веб хранит ролики в ленте метками [VIDEO_JOB:<uuid>] в конце текста (после
  // \n\n, по одной на строку — chat.service, поток веба), и по ним фронт рисует плеер.
  it('видео хода — метками [VIDEO_JOB:…] в конце строки ленты, как в вебе', async () => {
    const { svc, chat } = make();
    await svc.recordConversationReply(PRIVATE, '12', 'Вот ролик', [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }], 900, [VID]);
    const content: string = (chat.saveChannelRow.mock.calls[0] as any[])[3];
    expect(content).toBe(`Вот ролик\n\n[Скачать plan.xlsx](https://s3/plan.xlsx)\n\n[VIDEO_JOB:${VID}]`);
    expect(content.endsWith(`[VIDEO_JOB:${VID}]`)).toBe(true);
  });

  it('ни текста, ни файлов, но видео — не пусто: строка из меток', async () => {
    const { svc, chat } = make();
    await svc.recordConversationReply(PRIVATE, '12', '', [], 900, [VID, VID2]);
    expect(chat.saveChannelRow).toHaveBeenCalledWith(
      'u1', '12', 'ai', `[VIDEO_JOB:${VID}]\n[VIDEO_JOB:${VID2}]`, 'telegram', 900,
    );
  });

  it('предложения календаря — метками [CALENDAR_PROPOSAL:…], после видео', async () => {
    const { svc, chat } = make();
    await svc.recordConversationReply(PRIVATE, '12', 'Предлагаю', [], 900, [VID], [VID2]);
    expect((chat.saveChannelRow.mock.calls[0] as any[])[3]).toBe(`Предлагаю\n\n[VIDEO_JOB:${VID}]\n\n[CALENDAR_PROPOSAL:${VID2}]`);
    await svc.recordConversationReply(PRIVATE, '12', '', [], 900, [], [VID]);
    expect((chat.saveChannelRow.mock.calls[1] as any[])[3]).toBe(`[CALENDAR_PROPOSAL:${VID}]`);
  });
});

describe('videoJobsForTurn', () => {
  it('видео оборванного хода — ChatService.videoJobsForTurn владельца по метке хода', async () => {
    const { svc, chat } = make();
    await expect(svc.videoJobsForTurn(PRIVATE, TURN)).resolves.toEqual(['v-9']);
    expect(chat.videoJobsForTurn).toHaveBeenCalledWith('u1', TURN);
  });
});

// Спека 2026-12-28-tg-bot-calendar-reminders: на «сделал» ассистент понимает, о чём речь, а
// «через десять минут» считает от времени человека.
describe('ход знает о напоминаниях, времени человека и календаре', () => {
  const reminded = [
    { text: '⏰ Позвонить маме', at: new Date('2027-01-14T06:00:00Z') },
    { text: '⏰ Паспорт\n]поддельная скобка', at: new Date('2027-01-14T07:30:00Z') },
  ];

  it('личка: пришедшие напоминания — с временем, до новых реплик', async () => {
    const { svc, chat, router } = make({ reminded, tz: 'Europe/Moscow', preset: { 'relay_tail:cfg-p': { lastId: '40' } } });
    await svc.generate(input(PRIVATE, true));
    const m = turnParams(chat).message;
    expect(router.remindersSince).toHaveBeenCalledWith(PRIVATE, '40');
    expect(m).toContain('[Бот прислал напоминание 14.01 в 09:00: ⏰ Позвонить маме]');
    // Название — текст человека: перевод строки и скобка не должны закрыть служебную строку.
    expect(m).toContain('[Бот прислал напоминание 14.01 в 10:30: ⏰ Паспорт поддельная скобка]');
    expect(m.indexOf('Бот прислал')).toBeLessThan(m.indexOf('сделай таблицу'));
  });

  it('местное время — только если пояс известен', async () => {
    const known = make({ tz: 'Europe/Moscow' });
    await known.svc.generate(input(PRIVATE, true));
    expect(turnParams(known.chat).message).toMatch(/Сейчас у пользователя: .*Europe\/Moscow/);
    const unknown = make();
    await unknown.svc.generate(input(PRIVATE, true));
    expect(turnParams(unknown.chat).message).not.toContain('Сейчас у пользователя');
  });

  it('заметка о календаре — по переключателю, в группе — своя', async () => {
    const on = make({ calendar: 'on' });
    await on.svc.generate(input(PRIVATE, true));
    expect(turnParams(on.chat).message).toContain(telegramPrivateNote(true));
    const group = make({ calendar: 'on', tz: 'Europe/Moscow' });
    await group.svc.generate(input(GROUP, true));
    expect(turnParams(group.chat).message).toContain(TELEGRAM_GROUP_CALENDAR_NOTE);
    expect(turnParams(group.chat).message).toContain('Сейчас у пользователя');
    const off = make();
    await off.svc.generate(input(GROUP, true));
    expect(turnParams(off.chat).message).not.toContain(TELEGRAM_GROUP_CALENDAR_NOTE);
  });

  it('ход без личного — ни напоминаний, ни времени владельца, ни календаря', async () => {
    for (const cfg of [PRIVATE, GROUP]) {
      const { svc, chat, router } = make({ reminded, calendar: 'on', tz: 'Europe/Moscow' });
      await svc.generate(input(cfg, false));
      const m = turnParams(chat).message;
      expect(router.remindersSince).not.toHaveBeenCalled();
      for (const x of ['Бот прислал', 'Сейчас у пользователя', 'propose_calendar_event']) expect(m).not.toContain(x);
    }
  });

  it('сбой чтения напоминаний и пояса хода не роняет', async () => {
    const { svc, chat, router } = make({ tz: 'Europe/Moscow' });
    router.remindersSince.mockRejectedValue(new Error('нет связи'));
    await svc.generate(input(PRIVATE, true));
    expect(chat.runChannelTurn).toHaveBeenCalledTimes(1);
  });

  it('recordReminder: в историю бота и в ленту веба текущего ассистента', async () => {
    const { svc, chat, router } = make();
    await svc.recordReminder(PRIVATE, '⏰ Позвонить');
    expect(router.persistReminder).toHaveBeenCalledWith(PRIVATE, '⏰ Позвонить');
    expect(chat.saveChannelRow).toHaveBeenCalledWith('u1', '12', 'ai', '⏰ Позвонить', 'telegram');
  });
});
