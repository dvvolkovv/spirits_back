import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fetchMediaBytes } from '../common/net/own-media';
import { RelaySessionBusyError } from '../chat/chat.service';
import { TgBotService } from './tg-bot.service';
import { TgWebBusyError } from './tg-relay-turn.service';
import { tgText } from './tg-i18n';

jest.mock('../common/net/own-media');

/**
 * Ход через релей в handleChatMessage (спека 2026-12-25-tg-bot-via-relay,
 * разделы 1, 1а, 2, 4, 5): выбор пути, доставка, списание, история, лента
 * лички, сбои. Доставка по частям — tg-bot.relay-delivery.spec.ts, сборка
 * хода — tg-relay-turn.service.spec.ts. Старый путь без relayTurn сторожат
 * прежние спеки бота (tg-bot.products-tool.spec.ts и др.).
 */

const PRIVATE_CFG: any = {
  id: 'cfg-p', owner_user_id: 'u-owner', tg_chat_id: '111',
  voice_reply_mode: 'never', addressing_mode: 'always', status: 'active',
};
const GROUP_CFG: any = { ...PRIVATE_CFG, id: 'cfg-g', tg_chat_id: '-100123' };
const privateMsg = (extra: any = {}) => ({
  chat: { id: 111, type: 'private' }, from: { id: 111 }, message_id: 7, text: 'сделай таблицу', ...extra,
});
const groupMsg = (fromId: number) => ({
  chat: { id: -100123, type: 'supergroup' }, from: { id: fromId }, message_id: 8, text: 'сделай таблицу',
});

const relayOut = (over: any = {}) => ({
  text: '**Готово.** Таблица ниже.\n![](https://s3/a.png)',
  failed: false,
  tokens: 720,
  usd: 0.1,
  files: [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }],
  videoJobIds: [],
  conversation: { assistantId: '12' },
  ...over,
});

interface MakeOpts {
  /** undefined — сервис без relayTurn, как в старых спеках. */
  route?: { mode: 'off' | 'owner' | 'on'; route: 'relay' | 'legacy' } | Error;
  out?: any;
  generate?: (i: any) => Promise<any>;
  videoJobs?: string[];
  withProductCards?: boolean;
  /** Предложения календаря этого хода; undefined — сервиса карточек нет. */
  proposals?: string[];
}

function make(o: MakeOpts = {}) {
  const order: string[] = [];
  const queued = new Set<string>();
  const pg = {
    tryAdvisoryLock: jest.fn(async () => ({ release: jest.fn(async () => {}) })),
    query: jest.fn(async (sql: string, p?: any[]): Promise<{ rows: any[] }> => {
      if (/INSERT INTO tg_bot_video_jobs/.test(sql)) {
        order.push('video_row');
        if (queued.has(p![0])) return { rows: [] };
        queued.add(p![0]);
        return { rows: [{ job_id: p![0] }] };
      }
      return { rows: [{ first_name: 'Дмитрий' }] };
    }),
  };
  const identity = {
    getLinkeonIdByTgUserId: jest.fn(async (tg: number) => (tg === 111 ? 'u-owner' : 'u-other')),
    getIdentityByLinkeonId: jest.fn(async () => null),
  };
  const router = {
    persistUserMessage: jest.fn(async () => {}),
    shouldRespond: jest.fn(async () => true),
    isExplicitlyAddressed: jest.fn(() => true),
    markAnswerExpected: jest.fn(async () => {}),
    onlySpeakerIs: jest.fn(async (_c: any, tg: number) => tg === 111),
    generateReply: jest.fn(async (..._a: any[]) => ({ text: 'старый ответ', costUsd: 0.01 })),
    persistAssistantReply: jest.fn(async (..._a: any[]) => { order.push('persistAssistantReply'); }),
    consolidateAfterReply: jest.fn(async () => {}),
    persistTurnFailure: jest.fn(async (..._a: any[]) => {}),
  };
  const billing = {
    getBalance: jest.fn(async () => 100000),
    tokensForTurn: jest.fn(() => 36),
    tokensForRelayTurn: jest.fn(() => 900),
    deduct: jest.fn(async (..._a: any[]) => { order.push('deduct'); return 99100; }),
    alertIfExpensiveTurn: jest.fn(async () => {}),
    clearZeroBalanceFlag: jest.fn(async () => {}),
    checkBalanceAlerts: jest.fn(async () => {}),
    clearOwnerZeroBalanceDm: jest.fn(async () => {}),
  };
  const commands = { tryHandle: jest.fn(async () => false) };
  const meetings = { tryHandleLink: jest.fn(async () => false) };
  const grammy = {
    getBotUserId: jest.fn(async () => 999),
    sendChatAction: jest.fn(async () => {}),
    sendMessage: jest.fn(async (_c: number, text: string, _o?: any) => { order.push(`send:${text}`); return { message_id: 55 }; }),
    editMessageText: jest.fn(async (_c: number, _id: number, text: string) => { order.push(`edit:${text}`); }),
    deleteMessage: jest.fn(async () => {}),
    sendDocument: jest.fn(async (_c: number, _b: Buffer, name: string, _o?: any) => { order.push(`doc:${name}`); }),
  };
  const misc = { generateImage: jest.fn(async () => ({ images: [{ url: 'https://s3/cat.png' }] })) };
  const productActionsTg = o.withProductCards ? { sendForTurn: jest.fn(async (..._a: any[]) => {}) } : undefined;
  const calendarCards = o.proposals === undefined ? undefined : {
    idsForTurn: jest.fn(async (_u: string, _t: string) => o.proposals!),
    sendForTurn: jest.fn(async (..._a: any[]) => { order.push('calendar_cards'); }),
  };
  const relayTurn = o.route === undefined ? undefined : {
    routeFor: jest.fn(async (_personal: boolean) => {
      if (o.route instanceof Error) throw o.route;
      return o.route;
    }),
    generate: jest.fn(o.generate ?? (async (_i: any) => o.out ?? relayOut())),
    clearTailMark: jest.fn(async (_cfg: any) => { order.push('clearTailMark'); }),
    recordConversationReply: jest.fn(async (..._a: any[]) => { order.push('feed'); }),
    videoJobsForTurn: jest.fn(async (_cfg: any, _turn: string) => o.videoJobs ?? []),
  };
  const svc = new TgBotService(
    pg as any, identity as any, null as any, null as any, router as any,
    null as any, billing as any, commands as any, meetings as any, grammy as any, misc as any, null as any,
    null as any, undefined, undefined, undefined, productActionsTg as any, undefined, relayTurn as any, calendarCards as any,
  );
  (svc as any).logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn(), debug: jest.fn() };
  const photo = jest.spyOn(svc as any, 'sendPhotoFromUrl').mockImplementation(async (..._a: any[]) => { order.push('photo'); });
  return { svc, order, pg, router, billing, grammy, misc, relayTurn: relayTurn!, productActionsTg: productActionsTg!, calendarCards: calendarCards!, photo };
}

const genInput = (relayTurn: { generate: jest.Mock }) => relayTurn.generate.mock.calls[0][0];
const sentTexts = (grammy: { sendMessage: jest.Mock }) => grammy.sendMessage.mock.calls.map((c: any[]) => String(c[1]));
const FAILED = '⚠️ Не получилось';
const VIDEO_QUEUED = '🎬 Видео в очереди';

let root: string;
let prevRoot: string | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-relay-wiring-'));
  prevRoot = process.env.TG_WORKSPACE_ROOT;
  process.env.TG_WORKSPACE_ROOT = root;
  (fetchMediaBytes as jest.Mock).mockResolvedValue({ data: Buffer.from('XLSX'), contentType: 'application/octet-stream' });
});
afterEach(() => {
  if (prevRoot === undefined) delete process.env.TG_WORKSPACE_ROOT;
  else process.env.TG_WORKSPACE_ROOT = prevRoot;
  fs.rmSync(root, { recursive: true, force: true });
  jest.clearAllMocks();
});

/** Файл «насоздавал ход» — в папке чата, с mtime после начала хода. */
function writeTurnFile(workspace: string, name: string): void {
  const f = path.join(workspace, name);
  fs.writeFileSync(f, 'pdf-bytes');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(f, later, later);
}

describe('выбор пути хода', () => {
  it('без relayTurn — старый путь целиком', async () => {
    const { svc, router, billing } = make();
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(router.generateReply).toHaveBeenCalledTimes(1);
    expect(billing.tokensForTurn).toHaveBeenCalledWith(0.01, 0);
    expect(billing.tokensForRelayTurn).not.toHaveBeenCalled();
    expect(router.persistAssistantReply).toHaveBeenCalledWith(PRIVATE_CFG, 'старый ответ', 'text', 36);
  });

  // Цепочка on → off → on: не сброшенная в off отметка подала бы первым ходом
  // через релей до 20 уже отвеченных реплик (в группе — ответ на старое при всех).
  it('off — старый путь; права хода переданы в выбор пути; после ответа отметка хвоста сброшена', async () => {
    const { svc, router, relayTurn, order } = make({ route: { mode: 'off', route: 'legacy' } });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(relayTurn.routeFor).toHaveBeenCalledWith(true);
    expect(relayTurn.generate).not.toHaveBeenCalled();
    expect(router.generateReply).toHaveBeenCalledTimes(1);
    expect(router.persistAssistantReply).toHaveBeenCalledWith(PRIVATE_CFG, 'старый ответ', 'text', 36);
    expect(relayTurn.clearTailMark).toHaveBeenCalledWith(PRIVATE_CFG);
    expect(order.indexOf('send:старый ответ')).toBeLessThan(order.indexOf('clearTailMark'));
    // Кроме выбора пути и сброса отметки — ни одного обращения к ходу через релей.
    const calls = Object.fromEntries(
      Object.entries(relayTurn).filter(([, f]) => jest.isMockFunction(f)).map(([k, f]) => [k, (f as jest.Mock).mock.calls.length]),
    );
    expect(Object.keys(calls).sort()).toEqual(
      ['clearTailMark', 'generate', 'recordConversationReply', 'routeFor', 'videoJobsForTurn'],
    );
    expect(calls).toEqual({ routeFor: 1, generate: 0, clearTailMark: 1, recordConversationReply: 0, videoJobsForTurn: 0 });
  });

  it('owner, ход без личного — старый путь, после ответа отметка хвоста сброшена', async () => {
    const { svc, router, relayTurn, order } = make({ route: { mode: 'owner', route: 'legacy' } });
    await (svc as any).handleChatMessage(groupMsg(222), GROUP_CFG);
    expect(relayTurn.routeFor).toHaveBeenCalledWith(false);
    expect(router.generateReply).toHaveBeenCalledTimes(1);
    expect(relayTurn.clearTailMark).toHaveBeenCalledWith(GROUP_CFG);
    expect(order.indexOf('send:старый ответ')).toBeLessThan(order.indexOf('clearTailMark'));
  });

  it('старый путь упал — отметку хвоста не сбрасываем: ответа не было', async () => {
    const { svc, router, relayTurn } = make({ route: { mode: 'owner', route: 'legacy' } });
    router.generateReply.mockRejectedValueOnce(new Error('upstream'));
    await expect((svc as any).handleChatMessage(groupMsg(222), GROUP_CFG)).rejects.toThrow('upstream');
    expect(relayTurn.clearTailMark).not.toHaveBeenCalled();
    expect(relayTurn.videoJobsForTurn).not.toHaveBeenCalled();
  });

  it('сбой выбора пути — старый путь, ход не падает; отметка хвоста после ответа сброшена', async () => {
    const { svc, router, relayTurn, grammy } = make({ route: new Error('settings down') });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).resolves.toBeUndefined();
    expect(router.generateReply).toHaveBeenCalledTimes(1);
    expect(relayTurn.generate).not.toHaveBeenCalled();
    expect(relayTurn.clearTailMark).toHaveBeenCalledWith(PRIVATE_CFG);
    expect(sentTexts(grammy).some((t) => t.startsWith(FAILED))).toBe(false);
  });
});

describe('ход через релей', () => {
  it('generate получает права хода, вложения, папку и метку хода; generateReply не зовётся', async () => {
    const { svc, router, relayTurn } = make({ route: { mode: 'owner', route: 'relay' } });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(router.generateReply).not.toHaveBeenCalled();
    expect(genInput(relayTurn)).toMatchObject({
      cfg: PRIVATE_CFG, ownerFirstName: 'Дмитрий', personal: true, attachments: [],
      workspace: path.join(root, 'cfg-p'), turn: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('метка хода — та же, что у карточек продуктов', async () => {
    const { svc, relayTurn, productActionsTg } = make({ route: { mode: 'on', route: 'relay' }, withProductCards: true });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(productActionsTg.sendForTurn.mock.calls[0][0].turn).toBe(genInput(relayTurn).turn);
  });

  it('ответ: простой текст, фото, файл документом; списание стоимостью хода; история и лента лички', async () => {
    const { svc, grammy, billing, router, relayTurn, photo } = make({ route: { mode: 'owner', route: 'relay' } });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(grammy.sendMessage).toHaveBeenCalledWith(111, 'Готово. Таблица ниже.', expect.objectContaining({ reply_to_message_id: 7 }));
    expect(photo).toHaveBeenCalledWith(111, 'https://s3/a.png', { reply_to_message_id: 7 });
    expect(grammy.sendDocument).toHaveBeenCalledWith(111, Buffer.from('XLSX'), 'plan.xlsx', { reply_to_message_id: 7 });
    expect(billing.tokensForRelayTurn).toHaveBeenCalledWith(720, 0);
    expect(billing.tokensForTurn).not.toHaveBeenCalled();
    expect(billing.deduct).toHaveBeenCalledWith('u-owner', 900);
    expect(router.persistAssistantReply).toHaveBeenCalledWith(
      PRIVATE_CFG, 'Готово. Таблица ниже.\n🖼 https://s3/a.png\n📎 plan.xlsx', 'text', 900,
    );
    // В ленту веба — ответ как есть: веб рисует разметку сам.
    expect(relayTurn.recordConversationReply).toHaveBeenCalledWith(
      PRIVATE_CFG, '12', relayOut().text, relayOut().files, 900, [], [],
    );
    expect(relayTurn.clearTailMark).not.toHaveBeenCalled();
    expect(router.persistTurnFailure).not.toHaveBeenCalled();
  });

  it('лента веба — сразу после хода: до доставки в Telegram и списания', async () => {
    const { svc, order } = make({ route: { mode: 'owner', route: 'relay' } });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(order.indexOf('feed')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('feed')).toBeLessThan(order.indexOf('send:Готово. Таблица ниже.'));
    expect(order.indexOf('feed')).toBeLessThan(order.indexOf('deduct'));
  });

  it('сбой доставки текста: видео хода всё равно в очереди (один раз), ответ уже в ленте, не списывается', async () => {
    const { svc, order, grammy, billing, relayTurn } = make({
      route: { mode: 'owner', route: 'relay' }, out: relayOut({ videoJobIds: ['v1'] }),
    });
    grammy.sendMessage.mockImplementation(async (_c: number, text: string) => {
      order.push(`send:${text}`);
      if (text === 'Готово. Таблица ниже.') throw new Error('400: Bad Request: message is too long');
      return { message_id: 55 };
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('too long');
    expect(order.filter((x) => x === 'video_row')).toHaveLength(1);
    expect(order.some((x) => x.startsWith(`send:${VIDEO_QUEUED}`))).toBe(true);
    expect(relayTurn.recordConversationReply).toHaveBeenCalledTimes(1);
    expect(billing.deduct).not.toHaveBeenCalled();
  });

  it('пустой ответ релея (ход из одних инструментов) — не сбой: «Готово.», предупреждение, история, списание', async () => {
    const { svc, grammy, billing, router } = make({
      route: { mode: 'owner', route: 'relay' }, out: relayOut({ text: '', files: [] }),
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).resolves.toBeUndefined();
    expect(sentTexts(grammy)).not.toContain('...');
    expect(grammy.sendMessage).toHaveBeenCalledWith(111, 'Готово.', expect.objectContaining({ reply_to_message_id: 7 }));
    const warns = ((svc as any).logger.warn as jest.Mock).mock.calls.map((c: any[]) => String(c[0]));
    expect(warns.some((w) => w.includes('cfg-p') && w.includes('720'))).toBe(true);
    expect(router.persistAssistantReply).toHaveBeenCalledWith(PRIVATE_CFG, 'Готово.', 'text', 900);
    expect(billing.deduct).toHaveBeenCalledWith('u-owner', 900);
    expect(router.persistTurnFailure).not.toHaveBeenCalled();
  });

  it('ответ из одного видео — в истории бота то, что ушло в чат, а не пустая строка', async () => {
    const { svc, router } = make({
      route: { mode: 'on', route: 'relay' }, out: relayOut({ text: '', files: [], videoJobIds: ['v1'] }),
    });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(String(router.persistAssistantReply.mock.calls[0][1])).toContain(VIDEO_QUEUED);
  });

  it('видео лички — и в ленту веба: задания хода уходят в recordConversationReply', async () => {
    const { svc, relayTurn } = make({ route: { mode: 'on', route: 'relay' }, out: relayOut({ videoJobIds: ['v1'] }) });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(relayTurn.recordConversationReply).toHaveBeenCalledWith(
      PRIVATE_CFG, '12', relayOut().text, relayOut().files, 900, ['v1'], [],
    );
  });

  it('видео хода — в очередь бота из результата хода', async () => {
    const { svc, order } = make({ route: { mode: 'on', route: 'relay' }, out: relayOut({ videoJobIds: ['v1'] }) });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(order).toContain('video_row');
    expect(order.some((x) => x.startsWith(`send:${VIDEO_QUEUED}`))).toBe(true);
  });

  it('ответ из одного файла — без «...»', async () => {
    const { svc, grammy } = make({ route: { mode: 'on', route: 'relay' }, out: relayOut({ text: '' }) });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(sentTexts(grammy)).not.toContain('...');
    expect(grammy.sendDocument).toHaveBeenCalledTimes(1);
  });

  it('группа через релей — без ленты веба (conversation null)', async () => {
    const { svc, router, relayTurn } = make({ route: { mode: 'on', route: 'relay' }, out: relayOut({ conversation: null }) });
    await (svc as any).handleChatMessage(groupMsg(222), GROUP_CFG);
    expect(genInput(relayTurn).personal).toBe(false);
    expect(router.persistAssistantReply).toHaveBeenCalledTimes(1);
    expect(relayTurn.recordConversationReply).not.toHaveBeenCalled();
  });

  it('сбой ленты веба не отменяет отправленный и оплаченный ответ', async () => {
    const { svc, billing, relayTurn } = make({ route: { mode: 'owner', route: 'relay' } });
    relayTurn.recordConversationReply.mockRejectedValueOnce(new Error('db down'));
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).resolves.toBeUndefined();
    expect(billing.deduct).toHaveBeenCalledWith('u-owner', 900);
  });

  it('статус — подпись по имени инструмента, без его аргументов', async () => {
    const { svc, grammy } = make({
      route: { mode: 'on', route: 'relay' },
      generate: async (i: any) => { i.onTool('Bash', 'cat /secret/path.txt'); return relayOut(); },
    });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(grammy.editMessageText).toHaveBeenCalledWith(111, 55, TgBotService.toolStatusLabel('Bash', 'ru'));
    expect(grammy.editMessageText.mock.calls.some((c: any[]) => String(c[2]).includes('secret'))).toBe(false);
  });

  it('личка ждёт хода в вебе — статус об этом', async () => {
    const { svc, grammy } = make({
      route: { mode: 'on', route: 'relay' },
      generate: async (i: any) => { i.onWaitingWeb(); return relayOut(); },
    });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(grammy.editMessageText).toHaveBeenCalledWith(111, 55, expect.stringContaining('веб-чате'));
  });

  describe('«печатает…» на время ожидания веб-хода', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());

    it('ожидание останавливает «печатает…», первый инструмент включает снова', async () => {
      const seen: Record<string, number> = {};
      const h: { grammy?: any } = {};
      const typing = () => h.grammy.sendChatAction.mock.calls.filter((c: any[]) => c[1] === 'typing').length;
      const { svc, grammy } = make({
        route: { mode: 'on', route: 'relay' },
        generate: async (i: any) => {
          jest.advanceTimersByTime(4100);
          seen.beforeWait = typing();
          i.onWaitingWeb();
          jest.advanceTimersByTime(20_000);
          seen.whileWaiting = typing() - seen.beforeWait;
          i.onTool('Bash');
          seen.resumedNow = typing() - seen.beforeWait;
          jest.advanceTimersByTime(8100);
          seen.afterResume = typing() - seen.beforeWait;
          return relayOut();
        },
      });
      h.grammy = grammy;
      await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
      expect(seen.beforeWait).toBeGreaterThanOrEqual(2);
      expect(seen.whileWaiting).toBe(0);
      expect(seen.resumedNow).toBe(1);
      expect(seen.afterResume).toBe(3);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('дождались веба — «печатает…» снова и статус «Думаю…»; первый инструмент второго интервала не заводит', async () => {
      const seen: Record<string, number> = {};
      const h: { grammy?: any } = {};
      const typing = () => h.grammy.sendChatAction.mock.calls.filter((c: any[]) => c[1] === 'typing').length;
      const { svc, grammy } = make({
        route: { mode: 'on', route: 'relay' },
        generate: async (i: any) => {
          i.onWaitingWeb();
          jest.advanceTimersByTime(20_000);
          const before = typing();
          i.onWebIdle();
          seen.resumedNow = typing() - before;
          seen.timersAfterIdle = jest.getTimerCount();
          jest.advanceTimersByTime(2000);
          i.onTool('Bash');
          seen.afterTool = typing() - before;
          seen.timersAfterTool = jest.getTimerCount();
          jest.advanceTimersByTime(8100);
          seen.afterTicks = typing() - before;
          return relayOut();
        },
      });
      h.grammy = grammy;
      await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
      const edits = grammy.editMessageText.mock.calls.map((c: any[]) => String(c[2]));
      const waitingAt = edits.findIndex((t: string) => t.includes('веб-чате'));
      expect(waitingAt).toBeGreaterThanOrEqual(0);
      expect(edits.slice(waitingAt + 1)[0]).toBe(tgText('ru', 'thinking'));
      expect(seen.resumedNow).toBe(1);
      // Один интервал «печатает…» и больше ничего.
      expect(seen.timersAfterIdle).toBe(1);
      expect(seen.afterTool).toBe(1);
      expect(seen.timersAfterTool).toBe(1);
      // 2000 + 8100 мс после onWebIdle — два тика одного интервала.
      expect(seen.afterTicks).toBe(3);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('маркеры {{…}} и папка чата — только старый путь', async () => {
    const relay = make({
      route: { mode: 'on', route: 'relay' },
      generate: async (i: any) => {
        writeTurnFile(i.workspace, 'report.pdf');
        return relayOut({ text: 'Вот {{image: кот}}', files: [] });
      },
    });
    await (relay.svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(relay.misc.generateImage).not.toHaveBeenCalled();
    expect(relay.grammy.sendDocument).not.toHaveBeenCalled();

    // Контроль: старый путь тот же файл шлёт, а маркер исполняет.
    const legacy = make({ route: { mode: 'off', route: 'legacy' } });
    legacy.router.generateReply.mockImplementationOnce(async (...a: any[]) => {
      writeTurnFile(a[4], 'report.pdf');
      return { text: 'Вот {{image: кот}}', costUsd: 0.01 };
    });
    await (legacy.svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(legacy.misc.generateImage).toHaveBeenCalledTimes(1);
    expect(legacy.grammy.sendDocument).toHaveBeenCalledWith(111, expect.any(Buffer), 'report.pdf', expect.anything());
  });
});

describe('сбои хода через релей: таймеры сняты', () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  it('занятый разговор — ни «печатает…», ни отложенной правки статуса', async () => {
    const { svc } = make({
      route: { mode: 'owner', route: 'relay' },
      generate: async (i: any) => { i.onTool('Bash'); i.onTool('Read'); throw new TgWebBusyError(); },
    });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('бросок хода — таймеры сняты', async () => {
    const { svc } = make({
      route: { mode: 'owner', route: 'relay' },
      generate: async (i: any) => { i.onTool('Bash'); i.onTool('Read'); throw new Error('stream aborted'); },
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('stream aborted');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('отложенная правка статуса не перетирает сообщение о сбое', async () => {
    const { svc, grammy, order } = make({
      route: { mode: 'owner', route: 'relay' },
      // Второй инструмент быстрее 1,5 с после первого — правка статуса отложена таймером.
      generate: async (i: any) => { i.onTool('Bash'); i.onTool('Read'); throw new Error('stream aborted'); },
    });
    grammy.editMessageText.mockImplementation(async (_c: number, _id: number, text: string) => {
      order.push(`edit:${text}`);
      // Пока уходит сообщение о сбое, проходит время — отложенная правка не должна сработать.
      if (text.startsWith(FAILED)) jest.advanceTimersByTime(3000);
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('stream aborted');
    const edits = order.filter((x) => x.startsWith('edit:'));
    expect(edits[edits.length - 1].startsWith(`edit:${FAILED}`)).toBe(true);
    expect(edits).not.toContain(`edit:${TgBotService.toolStatusLabel('Read', 'ru')}`);
  });
});

describe('сбои хода через релей', () => {
  it('личка занята вебом (TgWebBusyError) — честная строка, без списания, без поиска видео, без ленты', async () => {
    const { svc, grammy, billing, router, relayTurn } = make({
      route: { mode: 'owner', route: 'relay' },
      generate: async () => { throw new TgWebBusyError(); },
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).resolves.toBeUndefined();
    expect(grammy.editMessageText).toHaveBeenCalledWith(111, 55, expect.stringContaining('В веб-чате ещё идёт ответ'));
    expect(grammy.editMessageText.mock.calls.some((c: any[]) => String(c[2]).startsWith(FAILED))).toBe(false);
    expect(billing.deduct).not.toHaveBeenCalled();
    expect(router.persistAssistantReply).not.toHaveBeenCalled();
    expect(relayTurn.recordConversationReply).not.toHaveBeenCalled();
    expect(relayTurn.videoJobsForTurn).not.toHaveBeenCalled();
    // След в истории бота — детектор молчания закрывает чат по любой строке.
    expect(router.persistTurnFailure).toHaveBeenCalledTimes(1);
    // Статус остаётся уведомлением — его не удаляют.
    expect(grammy.deleteMessage).not.toHaveBeenCalled();
  });

  it('сессия группы занята (RelaySessionBusyError) — «минутку», без списания', async () => {
    const { svc, grammy, billing, relayTurn } = make({
      route: { mode: 'on', route: 'relay' },
      generate: async () => { throw new RelaySessionBusyError('tg_cfg-g_-100500_12_ru'); },
    });
    await expect((svc as any).handleChatMessage(groupMsg(222), GROUP_CFG)).resolves.toBeUndefined();
    expect(grammy.editMessageText).toHaveBeenCalledWith(-100123, 55, expect.stringMatching(/Минутку/));
    expect(billing.deduct).not.toHaveBeenCalled();
    expect(relayTurn.videoJobsForTurn).not.toHaveBeenCalled();
  });

  it('упавший ход с видео: видео в очереди, затем сообщение о сбое; не списывается и не пишется в ленту', async () => {
    const { svc, order, billing, router, relayTurn } = make({
      route: { mode: 'owner', route: 'relay' },
      out: relayOut({ failed: true, failReason: 'no_done', text: 'полуответ', tokens: 0, usd: 0, files: [], videoJobIds: ['v1'] }),
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow(/relay turn failed: no_done/);
    const queued = order.findIndex((x) => x.startsWith(`send:${VIDEO_QUEUED}`));
    const failed = order.findIndex((x) => x.startsWith(`edit:${FAILED}`));
    expect(order.indexOf('video_row')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('video_row')).toBeLessThan(queued);
    expect(queued).toBeLessThan(failed);
    expect(relayTurn.videoJobsForTurn).not.toHaveBeenCalled();
    expect(billing.deduct).not.toHaveBeenCalled();
    expect(router.persistAssistantReply).not.toHaveBeenCalled();
    expect(relayTurn.recordConversationReply).not.toHaveBeenCalled();
    expect(String(router.persistTurnFailure.mock.calls[0][1])).toContain('no_done');
  });

  it('обрыв хода (бросок): видео ищется по метке хода и уходит до сообщения о сбое', async () => {
    const { svc, order, billing, relayTurn } = make({
      route: { mode: 'owner', route: 'relay' },
      generate: async () => { throw new Error('stream aborted'); },
      videoJobs: ['v1'],
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('stream aborted');
    expect(relayTurn.videoJobsForTurn).toHaveBeenCalledWith(PRIVATE_CFG, genInput(relayTurn).turn);
    const queued = order.findIndex((x) => x.startsWith(`send:${VIDEO_QUEUED}`));
    expect(order.indexOf('video_row')).toBeLessThan(queued);
    expect(queued).toBeLessThan(order.findIndex((x) => x.startsWith(`edit:${FAILED}`)));
    expect(billing.deduct).not.toHaveBeenCalled();
  });

  it('обрыв без видео — только сообщение о сбое', async () => {
    const { svc, order } = make({
      route: { mode: 'owner', route: 'relay' },
      generate: async () => { throw new Error('stream aborted'); },
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('stream aborted');
    expect(order).not.toContain('video_row');
    expect(order.some((x) => x.startsWith(`edit:${FAILED}`))).toBe(true);
  });
});

// Карточки календаря (спека 2026-12-28-tg-bot-calendar-reminders, раздел 3).
describe('ход через релей: предложения календаря', () => {
  const route = { mode: 'on', route: 'relay' } as const;

  it('карточки уходят после ответа, по метке этого хода, владельцу', async () => {
    const { svc, order, relayTurn, calendarCards } = make({ route, proposals: ['p1'] });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(calendarCards.sendForTurn).toHaveBeenCalledTimes(1);
    expect(calendarCards.sendForTurn).toHaveBeenCalledWith({
      userId: 'u-owner', turn: genInput(relayTurn).turn, sourceChatId: 111, lang: expect.any(String),
    });
    expect(order.indexOf('send:Готово. Таблица ниже.')).toBeLessThan(order.indexOf('calendar_cards'));
  });

  it('личка: метки предложений — в ленту веба, там та же карточка', async () => {
    const { svc, relayTurn } = make({ route, proposals: ['p1', 'p2'] });
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(relayTurn.recordConversationReply).toHaveBeenCalledWith(
      PRIVATE_CFG, '12', relayOut().text, relayOut().files, 900, [], ['p1', 'p2'],
    );
  });

  it('группа владельца: карточку просим отправить, чат-источник — группа', async () => {
    const { svc, calendarCards } = make({ route, proposals: ['p1'], out: relayOut({ conversation: null }) });
    await (svc as any).handleChatMessage(groupMsg(111), GROUP_CFG);
    expect(calendarCards.sendForTurn.mock.calls[0][0].sourceChatId).toBe(-100123);
  });

  it('ход без личного и старый путь — карточек не ищем', async () => {
    const guest = make({ route, proposals: ['p1'], out: relayOut({ conversation: null }) });
    await (guest.svc as any).handleChatMessage(groupMsg(222), GROUP_CFG);
    expect(guest.calendarCards.sendForTurn).not.toHaveBeenCalled();
    const legacy = make({ route: { mode: 'off', route: 'legacy' }, proposals: ['p1'] });
    await (legacy.svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(legacy.calendarCards.sendForTurn).not.toHaveBeenCalled();
  });

  it('ход упал после предложения — карточка всё равно приходит, один раз', async () => {
    const { svc, order, calendarCards } = make({ route, proposals: ['p1'], generate: async () => { throw new Error('stream aborted'); } });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('stream aborted');
    expect(calendarCards.sendForTurn).toHaveBeenCalledTimes(1);
    expect(order.findIndex((x) => x.startsWith(`edit:${FAILED}`))).toBeLessThan(order.indexOf('calendar_cards'));
  });

  it('ответ не доставлен — карточка всё равно приходит', async () => {
    const { svc, grammy, calendarCards } = make({ route, proposals: ['p1'] });
    grammy.sendMessage.mockImplementation(async (_c: number, text: string) => {
      if (text === 'Готово. Таблица ниже.') throw new Error('400: Bad Request');
      return { message_id: 55 };
    });
    await expect((svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG)).rejects.toThrow('400');
    expect(calendarCards.sendForTurn).toHaveBeenCalledTimes(1);
  });

  it('сбой карточек и поиска меток хода не роняет ответ и списание', async () => {
    const { svc, billing, relayTurn, calendarCards } = make({ route, proposals: ['p1'] });
    calendarCards.sendForTurn.mockRejectedValue(new Error('нет связи'));
    calendarCards.idsForTurn.mockRejectedValue(new Error('нет связи'));
    await (svc as any).handleChatMessage(privateMsg(), PRIVATE_CFG);
    expect(billing.deduct).toHaveBeenCalledWith('u-owner', 900);
    expect(relayTurn.recordConversationReply).toHaveBeenCalledTimes(1);
  });
});
