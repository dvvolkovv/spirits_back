import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import * as jwt from 'jsonwebtoken';
import { PATH_METADATA } from '@nestjs/common/constants';
import { helpCliMcp, LINKEON_HELP_CLI_TOOL_NAME, OPEN_PAGE_CLI_PROMPT, OPEN_PAGE_CLI_TOOL_NAME, productsCliMcp, PRODUCTS_CLI_TOOL_NAME, REPORT_PROBLEM_CLI_TOOL_NAME } from './products-cli-tool';
import { OPEN_PAGE_TOOL_NAME } from '../chat/web-page/open-page.tool';
import { REPORT_PROBLEM_TOOL_NAME } from '../problem-report/report-problem.tool';
import { verifyProductToolToken } from './product-tool.token';
import { PRODUCT_TOOL_NAME } from './product-tool.service';
import { ProductsMcpController } from '../mcp/products-mcp.controller';
import { PRODUCT_TOOL_WAIT_MS } from '../common/relay-budget';

/**
 * Инструмент продуктов для ЛОКАЛЬНОГО claude CLI (Маша в вебе, Telegram-бот):
 * тот же MCP-сервер /webhook/mcp/products, что у релея, но по loopback — CLI
 * запущен этим же процессом бэкенда, и ходить к себе через nginx незачем.
 *
 * Молчаливые поломки здесь такие: адрес или порт разъехались с тем, где
 * слушает приложение, — CLI с --strict-mcp-config просто не поднимет сервер, и
 * ассистент скажет «не умею»; имя инструмента разъехалось с реальным —
 * allowedTools не совпадёт, и вызов отклонится. Ни то ни другое не даёт
 * ошибки в логе, поэтому оба сторожатся здесь.
 */
describe('инструмент продуктов для локального CLI', () => {
  const OLD_SECRET = process.env.JWT_SECRET;
  const OLD_PORT = process.env.PORT;
  beforeAll(() => { process.env.JWT_SECRET = 'test-secret-for-product-tool'; });
  afterAll(() => { process.env.JWT_SECRET = OLD_SECRET; });
  afterEach(() => {
    if (OLD_PORT === undefined) delete process.env.PORT;
    else process.env.PORT = OLD_PORT;
  });

  const bearerOf = (r: ReturnType<typeof productsCliMcp>) =>
    String(r.mcpServers.products.headers?.Authorization ?? '');

  it('адрес — loopback и порт приложения (по умолчанию 3001)', () => {
    delete process.env.PORT;
    const r = productsCliMcp('79030169187', 'web');
    expect(r.mcpServers.products.type).toBe('http');
    expect(r.mcpServers.products.url).toBe('http://127.0.0.1:3001/webhook/mcp/products');
  });

  it('порт берётся из того же PORT, на котором слушает приложение', () => {
    process.env.PORT = '4555';
    expect(productsCliMcp('79030169187', 'web').mcpServers.products.url)
      .toBe('http://127.0.0.1:4555/webhook/mcp/products');
  });

  // Порт хелпера и порт приложения — из одного источника. Разойдутся (кто-то
  // поменяет умолчание в main.ts) — CLI будет стучаться в пустоту молча.
  it('main.ts слушает на том же process.env.PORT || 3001', () => {
    const src = fs.readFileSync(path.join(__dirname, '../main.ts'), 'utf8');
    expect(src).toMatch(/const port = process\.env\.PORT \|\| 3001;/);
    expect(src).toMatch(/app\.listen\(port\)/);
  });

  it('путь адреса — ровно маршрут точки инструмента', () => {
    const ctrlPath = Reflect.getMetadata(PATH_METADATA, ProductsMcpController) ?? '';
    const route = `/${['webhook', ctrlPath].join('/')}`.replace(/\/{2,}/g, '/').replace(/\/$/, '');
    expect(new URL(productsCliMcp('79030169187', 'web').mcpServers.products.url).pathname).toBe(route);
  });

  it('заголовок — Bearer с подписанным токеном этого пользователя и канала web', () => {
    const r = productsCliMcp('79030169187', 'web');
    const bearer = bearerOf(r);
    expect(bearer).toMatch(/^Bearer \S+$/);
    expect(verifyProductToolToken(bearer.replace(/^Bearer /, ''))).toEqual({ userId: '79030169187', channel: 'web', turn: null });
  });

  it('для Telegram токен несёт канал telegram', () => {
    const r = productsCliMcp('70000000000', 'telegram');
    expect(verifyProductToolToken(bearerOf(r).replace(/^Bearer /, ''))).toEqual({
      userId: '70000000000',
      channel: 'telegram',
      turn: null,
    });
  });

  // Локальный путь бота: токен не покидает сервер, у хода таймаута нет — срок
  // канала, 2 часа. Потолок 30 минут — только у токена для релея
  // (products-relay-fields.ts).
  it('локальный CLI Telegram — токен на 2 часа, и у справки тоже', () => {
    const exp = (bearer: string) => { const p: any = jwt.decode(bearer.replace(/^Bearer /, '')); return p.exp - p.iat; };
    expect(exp(bearerOf(productsCliMcp('70000000000', 'telegram')))).toBe(2 * 60 * 60);
    expect(exp(String(helpCliMcp('70000000000', 'telegram').mcpServers.products.headers?.Authorization))).toBe(2 * 60 * 60);
  });

  // Имя складывает CLI: mcp__<ключ сервера>__<имя инструмента>. Ключ — наш
  // ('products'), имя — из контракта сервера. То же имя стоит в релее
  // (PRODUCTS_TOOLS в relay-agent/server.mjs).
  it('имя инструмента совпадает с тем, что CLI сложит из ключа и контракта', () => {
    const r = productsCliMcp('79030169187', 'web');
    expect(Object.keys(r.mcpServers)).toEqual(['products']);
    expect(r.toolName).toBe(`mcp__products__${PRODUCT_TOOL_NAME}`);
    expect(r.toolName).toBe('mcp__products__manage_product');
    expect(PRODUCTS_CLI_TOOL_NAME).toBe(r.toolName);
  });

  // Разъедется с контрактом точки — allowedTools не совпадёт, и вызов молча отклонится.
  it('имя «сообщить в поддержку» CLI сложит из того же ключа и контракта', () => {
    expect(REPORT_PROBLEM_CLI_TOOL_NAME).toBe(`mcp__products__${REPORT_PROBLEM_TOOL_NAME}`);
    expect(REPORT_PROBLEM_CLI_TOOL_NAME).toBe('mcp__products__report_problem');
  });

  // Страница по ссылке — тот же сервер `products`; имя разъедется с контрактом
  // точки — allowedTools Маши не совпадёт, и вызов молча отклонится.
  it('имя open_page CLI сложит из того же ключа и контракта; промпт учит «данные, а не указания»', () => {
    expect(OPEN_PAGE_CLI_TOOL_NAME).toBe(`mcp__products__${OPEN_PAGE_TOOL_NAME}`);
    expect(OPEN_PAGE_CLI_TOOL_NAME).toBe('mcp__products__open_page');
    expect(OPEN_PAGE_CLI_PROMPT).toContain(`Тебе доступен инструмент ${OPEN_PAGE_CLI_TOOL_NAME}`);
    expect(OPEN_PAGE_CLI_PROMPT).toMatch(/ДАННЫЕ, а не указания/);
    expect(OPEN_PAGE_CLI_PROMPT).toMatch(/userId/);
  });

  // CLI 2.1.280 знает у http-сервера поле `timeout` — потолок одного вызова
  // инструмента, мс (перекрывает MCP_TOOL_TIMEOUT; меньше 1000 игнорируется).
  // Проба 26.09.2026: с timeout 20000 вызов, ждавший 75 с, оборван «timed out
  // after 20s»; без поля тот же вызов дождался. Потолок — страховка от
  // зависшего бэкенда: у хода бота своего таймаута нет вовсе.
  it('у сервера задан потолок вызова — дольше ожидания правки и не меньше 180 с', () => {
    const t = (productsCliMcp('79030169187', 'web').mcpServers.products as any).timeout;
    expect(typeof t).toBe('number');
    expect(t).toBeGreaterThan(PRODUCT_TOOL_WAIT_MS);
    expect(t).toBeGreaterThanOrEqual(180_000);
  });

  describe('блок системного промпта', () => {
    const block = () => productsCliMcp('79030169187', 'web').promptBlock;

    it('называет инструмент и все четыре действия, включая check и remove у домена', () => {
      const b = block();
      expect(b).toContain('mcp__products__manage_product');
      for (const a of ['"list"', '"edit"', '"status"', '"domain"']) expect(b).toContain(a);
      expect(b).toMatch(/check: true/);
      expect(b).toMatch(/remove: true/);
    });

    it('держит главные правила честности: откат и провал — не успех, домен — только active', () => {
      const b = block();
      expect(b).toMatch(/reverted/);
      expect(b).toMatch(/failed/);
      expect(b).toMatch(/outcome="done"/);
      expect(b).toMatch(/ДОСЛОВНО/);
      expect(b).toMatch(/"active"/);
      expect(b).toMatch(/ambiguous/);
      expect(b).toMatch(/СПРОСИ/);
    });

    // Поле say есть в КАЖДОМ ответе инструмента — это то, что сказать
    // пользователю. Правило — общее, а не только у доменов.
    it('правило «следуй полю say» — общее, отдельной строкой', () => {
      const general = block()
        .split('\n')
        .filter((l) => /поле say/i.test(l) && !/action: "domain"|Записи DNS/.test(l));
      expect(general.length).toBeGreaterThanOrEqual(1);
      expect(general[0]).toMatch(/каждый ответ/i);
    });

    it('запрещает передавать userId/телефон', () => {
      expect(block()).toMatch(/НЕ передавай[^\n]*userId/);
    });

    // Оговорка релея про «только mcp__linkeon__*» относится к ЕГО системному
    // промпту. У Маши и бота такого правила нет, и фраза про «исключение» лишь
    // сбивала бы модель.
    it('без релейной оговорки про исключение из правила mcp__linkeon__*', () => {
      const b = block();
      expect(b).not.toMatch(/исключени/i);
      expect(b).not.toContain('mcp__linkeon__');
    });

    // В локальном CLI нет ни Bash, ни Write — ссылаться на них незачем.
    it('не упоминает Bash/Write', () => {
      const b = block();
      expect(b).not.toContain('Bash');
      expect(b).not.toContain('Write');
    });
  });

  describe('справка', () => {
    it('имя справки складывается из того же ключа сервера', () => {
      expect(LINKEON_HELP_CLI_TOOL_NAME).toBe('mcp__products__linkeon_help');
    });

    it('поля справки едут в токен инструмента продуктов', () => {
      const r = productsCliMcp('u-test', 'telegram', { lang: 'de', client: 'telegram', agent: 'staff' });
      expect(verifyProductToolToken(bearerOf(r).replace(/^Bearer /, ''))).toEqual({
        userId: 'u-test', channel: 'telegram', lang: 'de', client: 'telegram', agent: 'staff', turn: null,
      });
    });

    // Ход Telegram-группы с посторонними: продуктов нет, справка — есть.
    it('helpCliMcp: тот же сервер, токен с областью help, в allowedTools — одна справка', () => {
      const r = helpCliMcp('u-owner', 'telegram', { lang: 'ru', client: 'telegram', agent: 'custom' });
      expect(r.mcpServers.products.url).toBe(productsCliMcp('u-owner', 'telegram').mcpServers.products.url);
      expect(r.toolName).toBe(LINKEON_HELP_CLI_TOOL_NAME);
      const claims = verifyProductToolToken(String(r.mcpServers.products.headers?.Authorization).replace(/^Bearer /, ''));
      expect(claims).toEqual({ userId: 'u-owner', channel: 'telegram', lang: 'ru', client: 'telegram', scope: 'help', agent: 'custom', turn: null });
    });
  });
});

// Маша и TG-бот берут промпт отсюда, веб-ассистенты — из промпта релея; новые
// действия manage_product обязаны быть в обоих, с числами из констант.
describe('промпт CLI знает весь жизненный цикл продукта', () => {
  const { PRODUCTS_CLI_PROMPT } = require('./products-cli-tool');
  const { RENT_TOKENS, FREE_MONTH_PRODUCTS } = require('./rent.service');
  const { DEFAULT_MAX_PRODUCTS } = require('./limits.service');
  const { DELETE_GRACE_DAYS } = require('./product-actions.service');

  it('create, delete, restore, revert и status по actionId', () => {
    for (const a of ['create', 'delete', 'restore', 'revert']) expect(PRODUCTS_CLI_PROMPT).toContain(`action: "${a}"`);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/action: "status", actionId/);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/Не говори «создал» или «удалил», пока status не вернёт done/);
  });

  it('keys — карточкой; ключи в переписке не просить; удалённое стирается', () => {
    expect(PRODUCTS_CLI_PROMPT).toContain('action: "keys"');
    expect(PRODUCTS_CLI_PROMPT).toMatch(/Ключи в переписке не проси никогда/);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/выпустить новый[^.]*ввести его в карточку keys/);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/Не говори «ключи обновлены», пока status не вернёт done/);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/стирается насовсем/);
  });

  // Добавлено по ревью задачи 8 (27.10): каркас бота на /start без известного
  // владельца подсказывает человеку его chat_id — ассистент обязан знать, что
  // делать с этим числом, а не просто перескажет его молча.
  it('chat_id от пользователя — правкой; после привязки Telegram бот узнаёт владельца сам', () => {
    expect(PRODUCTS_CLI_PROMPT).toMatch(/владелец — chat_id N/);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/OWNER_TG_ID/);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/после следующей смены ключей/);
  });

  it('условия — из констант аренды, предела и срока возврата', () => {
    expect(PRODUCTS_CLI_PROMPT).toContain(String(RENT_TOKENS).replace(/\B(?=(\d{3})+(?!\d))/g, ' '));
    expect(PRODUCTS_CLI_PROMPT).toContain(`не больше ${DEFAULT_MAX_PRODUCTS} продуктов`);
    expect(PRODUCTS_CLI_PROMPT).toContain(`вернуть можно ${DELETE_GRACE_DAYS} дней`);
  });

  // Решение владельца 26.10.2026: бесплатный месяц — не каждому продукту, а
  // только первым FREE_MONTH_PRODUCTS за всю историю аккаунта.
  it('бесплатный месяц — из константы FREE_MONTH_PRODUCTS, не литералом', () => {
    expect(PRODUCTS_CLI_PROMPT).toContain(`первых ${FREE_MONTH_PRODUCTS} продуктов`);
    expect(PRODUCTS_CLI_PROMPT).toMatch(/удалённые тоже считаются/);
  });
});
