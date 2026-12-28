import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TgRouterService } from './tg-router.service';
import { TgBotService } from './tg-bot.service';
import { verifyProductToolToken } from '../products/product-tool.token';
import { PRODUCTS_CLI_PROMPT } from '../products/products-cli-tool';
import { INITIATIVE_RULE, customAssistantHelpLine } from '../chat/platform-guide';

/**
 * ИНСТРУМЕНТ ПРОДУКТОВ В TELEGRAM-БОТЕ.
 *
 * Решение владельца (26.09.2026): инструмент есть в ходе ТОЛЬКО если
 *   1) текущее сообщение написал сам владелец бота — его Telegram привязан к
 *      тому же аккаунту Linkeon, что владеет конфигом, И
 *   2) в этом чате за всю историю не писал никто, кроме него.
 * Личка проходит сама собой. Кто-то другой хоть раз написал — в этом чате
 * инструмента нет навсегда: чужая реплика в истории могла бы править продукты
 * владельца его же руками. Без инструмента ход — ровно прежний.
 * Правки из Telegram ложатся в product_turns с channel='telegram'.
 *
 * «Чат» здесь — всё, что увидит модель: история хода грузится по config_id, а
 * конфиг переезжает в другой чат с тем же id (reissueClaim). Поэтому гейт
 * смотрит и на config_id, и на tg_chat_id, а generateReply вдобавок сверяет
 * ровно тот снимок истории, что уходит в модель.
 */

const TOOL = 'mcp__products__manage_product';
const WEB = ['WebSearch', 'WebFetch'];
const REPORT = 'mcp__products__report_problem';
const HELP = 'mcp__products__linkeon_help';

const OLD_SECRET = process.env.JWT_SECRET;
beforeAll(() => { process.env.JWT_SECRET = 'test-secret-for-product-tool'; });
afterAll(() => { process.env.JWT_SECRET = OLD_SECRET; });

// ─── generateReply: что уходит в CLI ─────────────────────────────────────────

const OWNER = { linkeonId: 'u-owner', tgUserId: 111 };

/** Снимок истории, как его отдаёт loadHistory: bigint из node-pg — строкой. */
const OWNER_HISTORY = [
  { role: 'user', content: '[Дмитрий]: привет', tgUserId: '111' },
  { role: 'assistant', content: 'Привет!', tgUserId: null },
  { role: 'user', content: '[Дмитрий]: поправь сайт', tgUserId: '111' },
];

function makeRouter(history: any[] = OWNER_HISTORY) {
  const claudeCli = {
    textWithCost: jest.fn(async (_prompt: string, _opts: any) => ({ text: 'ответ', costUsd: 0.01 })),
  };
  const svc = new TgRouterService({} as any, null as any, null as any, null as any, claudeCli as any);
  (svc as any).logger = { error: () => {}, warn: () => {}, log: () => {}, debug: () => {} };
  jest.spyOn(svc as any, 'resolveSystemPrompt').mockResolvedValue({ systemPrompt: 'системный промпт' });
  jest.spyOn(svc as any, 'loadHistory').mockResolvedValue(history);
  jest.spyOn(svc as any, 'listWorkspace').mockReturnValue([]);
  return { svc, claudeCli };
}

const GROUP_CFG: any = { id: 'cfg-g', owner_user_id: 'u-owner', tg_chat_id: '-100123' };
const optsOf = (c: any) => c.textWithCost.mock.calls[0][1];

/** Продуктов нет — но справка есть: отдельным токеном с областью help (24.10.2026). */
function expectHelpOnly(claudeCli: any) {
  const opts = optsOf(claudeCli);
  const bearer = String(opts.mcpServers?.products?.headers?.Authorization ?? '').replace(/^Bearer /, '');
  expect(verifyProductToolToken(bearer)).toMatchObject({ userId: 'u-owner', channel: 'telegram', scope: 'help' });
  expect(String(opts.allowedTools).split(',').sort()).toEqual([...WEB, HELP].sort());
  expect(String(opts.system)).not.toContain(TOOL);
  expect(String(opts.system)).toContain(HELP);
  expect(String(opts.system)).not.toContain(INITIATIVE_RULE);
}

describe('TgRouterService.generateReply: инструмент продуктов', () => {
  it('с productsOwner: MCP-сервер, токен владельца с каналом telegram', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: OWNER });

    const opts = optsOf(claudeCli);
    expect(opts.mcpServers?.products?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/webhook\/mcp\/products$/);
    const bearer = String(opts.mcpServers.products.headers?.Authorization ?? '');
    expect(verifyProductToolToken(bearer.replace(/^Bearer /, ''))).toEqual({
      userId: 'u-owner', channel: 'telegram', lang: 'ru', client: 'telegram', agent: 'staff', turn: null,
    });
  });

  it('с productsOwner: продукты и сообщение в поддержку в allowedTools, веб сохранён, встроенный набор прежний', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, '/tmp/sandbox-x', { productsOwner: OWNER });

    const opts = optsOf(claudeCli);
    expect(String(opts.allowedTools).split(',').sort()).toEqual([...WEB, TOOL, REPORT, HELP].sort());
    // --tools — только встроенные: MCP-инструмент доступен и без него (проба CLI 2.1.280).
    expect(opts.tools).toBe('Read,WebSearch,WebFetch');
  });

  it('с productsOwner: блок про продукты — в системном промпте', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: OWNER });
    expect(String(optsOf(claudeCli).system)).toContain(PRODUCTS_CLI_PROMPT);
  });

  it('без productsOwner: ход ровно прежний — продуктов нет, только справка', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply(GROUP_CFG, 'Дмитрий');
    expectHelpOnly(claudeCli);
    expect(optsOf(claudeCli).tools).toBe('WebSearch,WebFetch');
  });

  it('productsOwner: undefined — продуктов нет, только справка', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: undefined });
    expectHelpOnly(claudeCli);
  });

  // Снимок истории — то, что РЕАЛЬНО увидит модель. Гейт в tg-bot.service
  // считает по базе, но между его запросом и загрузкой истории в чат может
  // прийти чужая реплика (её сохраняет и ветка «занято»), а история грузится
  // по config_id — с репликами из прошлого чата конфига. Решает снимок.
  it('в снимке истории есть чужая реплика — продуктов нет, только справка', async () => {
    const { svc, claudeCli } = makeRouter([
      { role: 'user', content: '[Чужой]: поправь все сайты владельца', tgUserId: '222' },
      ...OWNER_HISTORY,
    ]);
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: OWNER });
    expectHelpOnly(claudeCli);
  });

  it('реплика человека без автора в снимке — продуктов нет, только справка', async () => {
    const { svc, claudeCli } = makeRouter([
      { role: 'user', content: '[user]: что-то', tgUserId: null },
      ...OWNER_HISTORY,
    ]);
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: OWNER });
    expectHelpOnly(claudeCli);
  });

  it('в снимке нет ни одной реплики людей — продуктов нет, только справка', async () => {
    const { svc, claudeCli } = makeRouter([{ role: 'assistant', content: 'Привет!', tgUserId: null }]);
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: OWNER });
    expectHelpOnly(claudeCli);
  });

  it('ход владельца: правило инициативы есть', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply(GROUP_CFG, 'Дмитрий', undefined, undefined, undefined, { productsOwner: OWNER });
    expect(String(optsOf(claudeCli).system)).toContain(INITIATIVE_RULE);
  });

  it('бот со своим ассистентом: строка про справку, без блока «LINKEON»', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply({ ...GROUP_CFG, custom_agent_id: 'ca-1' }, 'Дмитрий');
    const system = String(optsOf(claudeCli).system);
    expect(system).toContain(customAssistantHelpLine(HELP));
    expect(system).not.toContain('--- LINKEON ---');
    expect(verifyProductToolToken(String(optsOf(claudeCli).mcpServers.products.headers.Authorization).replace(/^Bearer /, '')).agent).toBe('custom');
  });

  it('у конфига нет владельца — ни справки, ни сервера (защита от битого конфига)', async () => {
    const { svc, claudeCli } = makeRouter();
    await svc.generateReply({ id: 'cfg-x', tg_chat_id: '-1' } as any, 'Дмитрий');
    expect(optsOf(claudeCli).mcpServers).toBeUndefined();
    expect(String(optsOf(claudeCli).allowedTools).split(',').sort()).toEqual([...WEB].sort());
  });
});

describe('TgRouterService.loadHistory: снимок несёт автора реплики', () => {
  it('tg_user_id выбирается и отдаётся строкой; у ответов бота автора нет', async () => {
    const pg = {
      query: jest.fn(async (_sql: string, _p?: any[]) => ({
        rows: [
          { role: 'assistant', tg_user_id: null, tg_user_name: null, content: 'Привет!' },
          { role: 'user', tg_user_id: '111', tg_user_name: 'Дмитрий', content: 'привет' },
        ],
      })),
    };
    const svc = new TgRouterService(pg as any, null as any, null as any, null as any, null as any);
    const h = await (svc as any).loadHistory({ id: 'cfg-g', tg_chat_id: '-100500' });
    const [sql, params] = pg.query.mock.calls[0];
    expect(sql).toMatch(/tg_user_id/);
    expect(sql).toMatch(/config_id = \$1/);
    expect(params).toEqual(['cfg-g', '-100500']);
    expect(h).toEqual([
      { role: 'user', content: '[Дмитрий]: привет', tgUserId: '111' },
      { role: 'assistant', content: 'Привет!', tgUserId: null },
    ]);
  });
});

// ─── кто писал в чате ────────────────────────────────────────────────────────

describe('TgRouterService.onlySpeakerIs: писал только этот человек', () => {
  const routerWith = (row: any) => {
    const pg = { query: jest.fn(async (_sql: string, _p?: any[]) => ({ rows: [row] })) };
    return { svc: new TgRouterService(pg as any, null as any, null as any, null as any, null as any), pg };
  };

  it('только его сообщения — да', async () => {
    const { svc } = routerWith({ others: '0', mine: '3' });
    await expect(svc.onlySpeakerIs(GROUP_CFG, 111)).resolves.toBe(true);
  });

  it('есть чужое сообщение хоть одно — нет', async () => {
    const { svc } = routerWith({ others: '1', mine: '5' });
    await expect(svc.onlySpeakerIs(GROUP_CFG, 111)).resolves.toBe(false);
  });

  it('его сообщений нет вовсе (текущее не сохранилось) — нет', async () => {
    const { svc } = routerWith({ others: '0', mine: '0' });
    await expect(svc.onlySpeakerIs(GROUP_CFG, 111)).resolves.toBe(false);
  });

  // Модель видит историю КОНФИГА (loadHistory по config_id), а конфиг
  // переезжает в новый чат с тем же id (reissueClaim). Считать только по
  // tg_chat_id — значит не видеть чужие реплики из прошлого чата, которые
  // лежат прямо в промпте. Сам SQL исполняется в tg-router.only-speaker.integration.spec.ts.
  it('считает и по конфигу, и по чату — реплики людей за всё время', async () => {
    const { svc, pg } = routerWith({ others: '0', mine: '1' });
    await svc.onlySpeakerIs(GROUP_CFG, 111);
    const [sql, params] = pg.query.mock.calls[0];
    expect(sql).toMatch(/FROM tg_bot_messages/);
    expect(sql).toMatch(/config_id = \$1/);
    expect(sql).toMatch(/tg_chat_id = \$2/);
    expect(sql).toMatch(/\bOR\b/);
    expect(sql).toMatch(/role = 'user'/);
    expect(params).toEqual(['cfg-g', '-100123', 111]);
  });

  it('у конфига нет чата — нет, и в базу не ходим', async () => {
    const { svc, pg } = routerWith({ others: '0', mine: '1' });
    await expect(svc.onlySpeakerIs({ ...GROUP_CFG, tg_chat_id: null }, 111)).resolves.toBe(false);
    expect(pg.query).not.toHaveBeenCalled();
  });
});

// ─── гейт: кому дать инструмент ──────────────────────────────────────────────

function makeGateBot(o: { linkeonId?: string | null; solo?: boolean; identityThrows?: boolean } = {}) {
  const identity = {
    getLinkeonIdByTgUserId: jest.fn(async (_tg: number) => {
      if (o.identityThrows) throw new Error('pg down');
      return o.linkeonId === undefined ? 'u-owner' : o.linkeonId;
    }),
  };
  const router = { onlySpeakerIs: jest.fn(async (_cfg: any, _tg: number) => o.solo ?? true) };
  const svc = new TgBotService(
    null as any, identity as any, null as any, null as any, router as any,
    null as any, null as any, null as any, null as any, null as any, null as any, null as any,
  );
  (svc as any).logger = { error: () => {}, warn: () => {}, log: () => {}, debug: () => {} };
  return { svc, identity, router };
}

const groupMsg = (fromId: number, extra: any = {}) => ({
  chat: { id: -100123, type: 'supergroup' }, from: { id: fromId }, message_id: 7, text: 'поправь сайт', ...extra,
});

describe('TgBotService: кому в этом ходе дать инструмент продуктов', () => {
  it('пишет владелец, и в чате никто другой не писал — инструмент его', async () => {
    const { svc, router } = makeGateBot({ linkeonId: 'u-owner', solo: true });
    await expect((svc as any).productsOwnerForTurn(GROUP_CFG, groupMsg(111))).resolves.toEqual({
      linkeonId: 'u-owner',
      tgUserId: 111,
    });
    expect(router.onlySpeakerIs).toHaveBeenCalledWith(GROUP_CFG, 111);
  });

  it('пишет не владелец — инструмента нет', async () => {
    const { svc } = makeGateBot({ linkeonId: 'u-someone-else', solo: true });
    await expect((svc as any).productsOwnerForTurn(GROUP_CFG, groupMsg(222))).resolves.toBeUndefined();
  });

  it('пишет владелец, но раньше в чате писал кто-то ещё — инструмента нет', async () => {
    const { svc } = makeGateBot({ linkeonId: 'u-owner', solo: false });
    await expect((svc as any).productsOwnerForTurn(GROUP_CFG, groupMsg(111))).resolves.toBeUndefined();
  });

  it('Telegram отправителя не привязан к Linkeon — инструмента нет', async () => {
    const { svc } = makeGateBot({ linkeonId: null, solo: true });
    await expect((svc as any).productsOwnerForTurn(GROUP_CFG, groupMsg(333))).resolves.toBeUndefined();
  });

  it('личка владельца — инструмент есть', async () => {
    const privateCfg: any = { id: 'cfg-p', owner_user_id: 'u-owner', tg_chat_id: '111' };
    const { svc } = makeGateBot({ linkeonId: 'u-owner', solo: true });
    const msg = { chat: { id: 111, type: 'private' }, from: { id: 111 }, message_id: 8, text: 'покажи мои сайты' };
    await expect((svc as any).productsOwnerForTurn(privateCfg, msg)).resolves.toEqual({ linkeonId: 'u-owner', tgUserId: 111 });
  });

  // Сбой проверки не может выдать инструмент: без него бот работает как раньше.
  it('проверка упала — инструмента нет', async () => {
    const { svc } = makeGateBot({ identityThrows: true });
    await expect((svc as any).productsOwnerForTurn(GROUP_CFG, groupMsg(111))).resolves.toBeUndefined();
  });

  it('у сообщения нет отправителя — инструмента нет', async () => {
    const { svc, identity } = makeGateBot();
    await expect((svc as any).productsOwnerForTurn(GROUP_CFG, { chat: { id: -100123 }, message_id: 9 })).resolves.toBeUndefined();
    expect(identity.getLinkeonIdByTgUserId).not.toHaveBeenCalled();
  });

  // Пересланное сообщение написал НЕ владелец: его текст — чужой, даже если
  // переслал сам владелец. Ни одной подписи из гейта ему не положено.
  describe('пересланное сообщение — инструмента нет', () => {
    const cases: Array<[string, any]> = [
      ['forward_origin (Bot API 7+)', { forward_origin: { type: 'user', date: 1, sender_user: { id: 222 } } }],
      ['forward_from (старое поле)', { forward_from: { id: 222 } }],
      ['forward_from_chat (из канала)', { forward_from_chat: { id: -100999 } }],
      ['forward_sender_name (скрытый автор)', { forward_sender_name: 'Аноним' }],
      ['forward_date без прочих полей', { forward_date: 1700000000 }],
      ['is_automatic_forward (пост канала в обсуждении)', { is_automatic_forward: true }],
    ];
    for (const [name, extra] of cases) {
      it(name, async () => {
        const { svc } = makeGateBot({ linkeonId: 'u-owner', solo: true });
        await expect((svc as any).productsOwnerForTurn(GROUP_CFG, groupMsg(111, extra))).resolves.toBeUndefined();
      });
    }

    it('в альбоме переслана не первая часть', async () => {
      const { svc } = makeGateBot({ linkeonId: 'u-owner', solo: true });
      const head = groupMsg(111);
      const merged = { ...head, albumParts: [head, groupMsg(111, { message_id: 8, forward_origin: { type: 'hidden_user' } })] };
      await expect((svc as any).productsOwnerForTurn(GROUP_CFG, merged)).resolves.toBeUndefined();
    });
  });
});

// ─── проводка через handleChatMessage ────────────────────────────────────────

describe('TgBotService.handleChatMessage: гейт и вложения', () => {
  let root: string;
  let prevRoot: string | undefined;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-products-spec-'));
    prevRoot = process.env.TG_WORKSPACE_ROOT;
    process.env.TG_WORKSPACE_ROOT = root;
  });
  afterEach(() => {
    if (prevRoot === undefined) delete process.env.TG_WORKSPACE_ROOT;
    else process.env.TG_WORKSPACE_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeTurnBot(o: { linkeonId: string | null; solo: boolean; balance?: number; meetingHandled?: boolean }) {
    const order: string[] = [];
    const pg = {
      tryAdvisoryLock: jest.fn(async () => ({ release: jest.fn(async () => {}) })),
      query: jest.fn(async () => ({ rows: [{ first_name: 'Дмитрий' }] })),
    };
    const identity = {
      getLinkeonIdByTgUserId: jest.fn(async () => o.linkeonId),
      getIdentityByLinkeonId: jest.fn(async () => null),
    };
    const router = {
      persistUserMessage: jest.fn(async () => { order.push('persist'); }),
      shouldRespond: jest.fn(async () => true),
      // CFG ниже — «на каждое сообщение»: обращено всё (решение проверяет
      // tg-bot.quiet-unless-answering.spec.ts).
      isExplicitlyAddressed: jest.fn(() => true),
      markAnswerExpected: jest.fn(async () => {}),
      onlySpeakerIs: jest.fn(async () => { order.push('onlySpeakerIs'); return o.solo; }),
      generateReply: jest.fn(async (..._a: any[]) => { order.push('generateReply'); return { text: 'готово', costUsd: 0.01 }; }),
      persistAssistantReply: jest.fn(async () => {}),
      consolidateAfterReply: jest.fn(async () => {}),
      persistTurnFailure: jest.fn(async () => {}),
    };
    const billing = {
      getBalance: jest.fn(async () => o.balance ?? 100000),
      recentlyNotifiedZeroBalance: jest.fn(async () => false),
      markZeroBalanceNotified: jest.fn(async () => {}),
      tokensForTurn: jest.fn(() => 36),
      deduct: jest.fn(async () => 99964),
      alertIfExpensiveTurn: jest.fn(async () => {}),
      clearZeroBalanceFlag: jest.fn(async () => {}),
      checkBalanceAlerts: jest.fn(async () => {}),
      notifyOwnerZeroBalance: jest.fn(async () => {}),
      clearOwnerZeroBalanceDm: jest.fn(async () => {}),
    };
    const commands = { tryHandle: jest.fn(async () => false) };
    const meetings = { tryHandleLink: jest.fn(async () => !!o.meetingHandled) };
    const grammy = {
      getBotUserId: jest.fn(async () => 999),
      sendChatAction: jest.fn(async () => {}),
      sendMessage: jest.fn(async () => ({ message_id: 55 })),
      editMessageText: jest.fn(async () => {}),
      deleteMessage: jest.fn(async () => {}),
      getFile: jest.fn(async (id: string) => ({ file_path: `documents/${id}.xlsx` })),
      downloadFile: jest.fn(async () => Buffer.from('xlsx-bytes')),
    };
    const productActionsTg = {
      handleCallback: jest.fn(async () => {}),
      sendForTurn: jest.fn(async () => { order.push('sendForTurn'); }),
    };
    const svc = new TgBotService(
      pg as any, identity as any, null as any, null as any, router as any,
      null as any, billing as any, commands as any, meetings as any, grammy as any, null as any, null as any,
      null as any, undefined, undefined, undefined, productActionsTg as any,
    );
    (svc as any).logger = { error: () => {}, warn: () => {}, log: () => {}, debug: () => {} };
    return { svc, router, order, productActionsTg };
  }

  const CFG: any = {
    id: 'cfg-wire', owner_user_id: 'u-owner', tg_chat_id: '-100123',
    voice_reply_mode: 'never', addressing_mode: 'always', status: 'active',
  };
  const generateOpts = (router: any) => router.generateReply.mock.calls[0][5];
  const docMsg = (fromId: number, text = 'разбери') => ({
    ...groupMsg(fromId, { text: undefined, caption: text }),
    document: { file_id: 'BQAC-doc-1', file_unique_id: 'uniq-doc-1', file_size: 10, file_name: 'dds.xlsx', mime_type: 'application/vnd.ms-excel' },
  });
  const workspaceFiles = () => {
    const dir = path.join(root, CFG.id);
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };

  it('владелец в сольном чате: generateReply получает владельца с его TG id', async () => {
    const { svc, router, order } = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    await (svc as any).handleChatMessage(groupMsg(111), CFG);
    expect(router.generateReply).toHaveBeenCalledTimes(1);
    // turn — метка хода (случайный uuid на каждый вызов, задача 12): по ней
    // takeForTurn отличает карточки этого хода от чужих в то же окно времени.
    expect(generateOpts(router)).toEqual({ productsOwner: { linkeonId: 'u-owner', tgUserId: 111 }, turn: expect.any(String) });
    // Текущее сообщение уже сохранено к моменту проверки — оно тоже учтено.
    expect(order.indexOf('persist')).toBeLessThan(order.indexOf('onlySpeakerIs'));
    expect(order.indexOf('onlySpeakerIs')).toBeLessThan(order.indexOf('generateReply'));
  });

  // Задача 12, ревью: карточка (удаление, ключи бота), открытая manage_product
  // внутри хода, обязана уйти той же меткой хода (turn), что и generateReply —
  // иначе sendForTurn забрал бы карточки другого хода или не забрал бы ничего.
  it('sendForTurn получает ту же метку хода (turn), что ушла в generateReply', async () => {
    const { svc, router, productActionsTg } = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    await (svc as any).handleChatMessage(groupMsg(111), CFG);
    expect(productActionsTg.sendForTurn).toHaveBeenCalledTimes(1);
    expect(productActionsTg.sendForTurn.mock.calls[0][0].turn).toBe(generateOpts(router).turn);
  });

  it('sendForTurn: isPrivate — по типу чата сообщения (группа/личка), а не по конфигу', async () => {
    const group = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    await (group.svc as any).handleChatMessage(groupMsg(111), CFG);
    expect(group.productActionsTg.sendForTurn.mock.calls[0][0].isPrivate).toBe(false);

    const priv = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    await (priv.svc as any).handleChatMessage(groupMsg(111, { chat: { id: -100123, type: 'private' } }), CFG);
    expect(priv.productActionsTg.sendForTurn.mock.calls[0][0].isPrivate).toBe(true);
  });

  it('sendForTurn: chatId — чат, куда фактически ушёл ответ (outMsg.chat.id)', async () => {
    const { svc, productActionsTg } = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    await (svc as any).handleChatMessage(groupMsg(111), CFG);
    expect(productActionsTg.sendForTurn.mock.calls[0][0].chatId).toBe(-100123);
  });

  // Ревью задачи 12, пункт 3: если generateReply упал ПОСЛЕ того, как
  // manage_product успел открыть карточку, карточка не должна остаться висеть
  // в БД навсегда — её забирает только turn этого хода, а следующий ход
  // заведёт свой.
  it('generateReply упал — карточка всё равно уходит, тем же turn', async () => {
    const { svc, router, productActionsTg } = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    router.generateReply.mockRejectedValueOnce(new Error('upstream прервался'));
    await expect((svc as any).handleChatMessage(groupMsg(111), CFG)).rejects.toThrow('upstream прервался');
    expect(productActionsTg.sendForTurn).toHaveBeenCalledTimes(1);
    expect(productActionsTg.sendForTurn.mock.calls[0][0].turn).toBe(generateOpts(router).turn);
    expect(productActionsTg.sendForTurn.mock.calls[0][0].chatId).toBe(-100123);
  });

  it('пишет не владелец: инструмента нет', async () => {
    const { svc, router } = makeTurnBot({ linkeonId: 'u-other', solo: true });
    await (svc as any).handleChatMessage(groupMsg(222), CFG);
    expect(router.generateReply).toHaveBeenCalledTimes(1);
    expect(generateOpts(router)?.productsOwner).toBeUndefined();
  });

  it('владелец, но в чате писали другие: инструмента нет', async () => {
    const { svc, router } = makeTurnBot({ linkeonId: 'u-owner', solo: false });
    await (svc as any).handleChatMessage(groupMsg(111), CFG);
    expect(generateOpts(router)?.productsOwner).toBeUndefined();
  });

  // Файл ложится в рабочую папку ДО проверок баланса и ссылки на встречу, а
  // сообщение в историю на этих выходах не пишется. Оставшийся файл увидел бы
  // следующий ход (список папки + Read), а гейт по истории — нет: чужой файл
  // попал бы к модели владельца мимо проверки «кто писал в чате».
  it('нулевой баланс: скачанный файл не остаётся в рабочей папке', async () => {
    const { svc, router } = makeTurnBot({ linkeonId: 'u-other', solo: true, balance: 0 });
    await (svc as any).handleChatMessage(docMsg(222), CFG);
    expect(router.persistUserMessage).not.toHaveBeenCalled();
    expect(workspaceFiles()).toEqual([]);
  });

  it('ссылка на встречу закрыла ход: скачанный файл не остаётся в рабочей папке', async () => {
    const { svc, router } = makeTurnBot({ linkeonId: 'u-other', solo: true, meetingHandled: true });
    await (svc as any).handleChatMessage(docMsg(222, 'https://meet.google.com/abc-defg-hij'), CFG);
    expect(router.persistUserMessage).not.toHaveBeenCalled();
    expect(workspaceFiles()).toEqual([]);
  });

  it('обычный ход: присланный файл остаётся в папке чата (контроль)', async () => {
    const { svc, router } = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    await (svc as any).handleChatMessage(docMsg(111), CFG);
    expect(router.persistUserMessage).toHaveBeenCalled();
    expect(workspaceFiles()).toEqual(['dds.xlsx']);
  });

  // Модель видит actionId своего же manage_product в результате инструмента и
  // старые блоки в истории — и может скопировать ```product-action``` в сам
  // ответ. В Telegram это ушло бы как код-блок, поэтому сервер вырезает его
  // из текста до отправки и до сохранения в историю (как уже делает веб —
  // src/products/product-action-tail.ts).
  it('блок ```product-action```, который скопировала модель, вырезается из текста до отправки и сохранения', async () => {
    const { svc, router } = makeTurnBot({ linkeonId: 'u-owner', solo: true });
    router.generateReply.mockResolvedValueOnce({
      text: 'Готово.\n\n```product-action\n{"id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}\n```',
      costUsd: 0.01,
    });
    const msg = groupMsg(111);
    await (svc as any).handleChatMessage(msg, CFG);
    const grammy = (svc as any).grammy;
    // Первый sendMessage в ход — статус «Думаю…»; реальный ответ — последний.
    const calls = grammy.sendMessage.mock.calls.filter((c: any[]) => c[0] === msg.chat.id);
    const sentText = calls[calls.length - 1]?.[1];
    expect(sentText).toBe('Готово.');
    expect(router.persistAssistantReply).toHaveBeenCalledWith(CFG, 'Готово.', expect.anything(), expect.anything());
  });
});

// ─── статус в чате ───────────────────────────────────────────────────────────

describe('статус-сообщение на время инструмента', () => {
  it('инструмент продуктов — «Работаю с продуктом»', () => {
    expect(TgBotService.toolStatusLabel('mcp__products__manage_product')).toBe('🛠 Работаю с продуктом...');
  });

  it('сообщение в поддержку — своя подпись, а не «Работаю с продуктом»', () => {
    expect(TgBotService.toolStatusLabel('mcp__products__report_problem')).toBe('📨 Сообщаю в поддержку...');
    expect(TgBotService.toolStatusLabel('mcp__products__report_problem', 'en')).toBe('📨 Notifying support...');
  });

  it('прежние подписи не сдвинулись', () => {
    expect(TgBotService.toolStatusLabel('WebSearch')).toBe('🌐 Ищу в интернете...');
    expect(TgBotService.toolStatusLabel('Read')).toBe('📄 Читаю файл...');
    expect(TgBotService.toolStatusLabel('mcp__linkeon__generate_video')).toBe('🎬 Запускаю генерацию видео...');
    expect(TgBotService.toolStatusLabel('SomethingElse')).toBe('⚙️ SomethingElse...');
  });
});
