import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpController } from './mcp.controller';
import { signLinkeonToolToken } from './linkeon-tool.token';
import { GUEST_DENIAL, TELEGRAM_STAGE2_DENIAL, linkeonToolDenial } from './linkeon-tool-access';

afterEach(() => jest.restoreAllMocks());

function makeController() {
  const tools = { executeTool: jest.fn(async (..._a: any[]) => ({ ok: true, data: 'готово' })) };
  const problems = { reportToolFailure: jest.fn(() => ({ supportNotified: false })) };
  // Настоящая заглушка, а не {}: дойди отказ до reportFailure, пустой объект
  // бросил бы там, и исключение молча поймалось бы — проверка «в поддержку не
  // пишется» ничего бы не доказала.
  const chat = { activeAssistantFor: jest.fn(() => null) };
  const ctrl = new McpController(tools as any, problems as any, chat as any);
  jest.spyOn((ctrl as any).logger, 'log').mockImplementation(() => undefined);
  jest.spyOn((ctrl as any).logger, 'warn').mockImplementation(() => undefined);
  return { ctrl, tools, problems };
}
const bearer = (opts: any) => `Bearer ${signLinkeonToolToken('u1', opts)}`;
const textOf = (r: any) => JSON.parse(r.content[0].text);

describe('инструменты Linkeon: что кому можно', () => {
  it('чистая функция: guest без личного, telegram без этапа 2, веб — всё', () => {
    expect(linkeonToolDenial('read_calendar', { channel: 'telegram', scope: 'guest' })).toBe(GUEST_DENIAL);
    expect(linkeonToolDenial('manage_ad_draft', { channel: 'telegram', scope: 'guest' })).toBe(GUEST_DENIAL);
    expect(linkeonToolDenial('manage_routine', { channel: 'telegram', scope: 'full' })).toBe(TELEGRAM_STAGE2_DENIAL);
    expect(linkeonToolDenial('propose_calendar_event', { channel: 'telegram', scope: 'full' })).toBe(TELEGRAM_STAGE2_DENIAL);
    expect(linkeonToolDenial('read_calendar', { channel: 'telegram', scope: 'full' })).toBeNull();
    expect(linkeonToolDenial('generate_image', { channel: 'telegram', scope: 'guest' })).toBeNull();
    expect(linkeonToolDenial('manage_routine', { channel: 'web', scope: 'full' })).toBeNull();
  });

  it('посторонний: календарь отклонён, инструмент не вызывается, в поддержку не пишется', async () => {
    const { ctrl, tools, problems } = makeController();
    const r = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest' }), 'read_calendar', {});
    expect(r.isError).toBe(true);
    expect(textOf(r)).toEqual({ ok: false, error: GUEST_DENIAL });
    expect(tools.executeTool).not.toHaveBeenCalled();
    expect(problems.reportToolFailure).not.toHaveBeenCalled();
  });

  it('владелец в Telegram: рутина — этап 2, календарь читается', async () => {
    const { ctrl, tools } = makeController();
    const denied = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'full' }), 'manage_routine', { action: 'list' });
    expect(textOf(denied).error).toBe(TELEGRAM_STAGE2_DENIAL);
    const ok = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'full' }), 'read_calendar', { days: 7 });
    expect(ok.isError).toBe(false);
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'read_calendar', { days: 7 }, { turn: null });
  });

  it('картинка — посторонним тоже: платит владелец, как сейчас маркеры', async () => {
    const { ctrl, tools } = makeController();
    await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest' }), 'generate_image', { prompt: 'кот' });
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'generate_image', { prompt: 'кот' }, { turn: null });
  });

  it('tools/list показывает только доступное', () => {
    const { ctrl } = makeController();
    const names = (claims: any) => ctrl.listTools(claims).map((t: any) => t.name);
    expect(names({ channel: 'web', scope: 'full' })).toEqual(expect.arrayContaining(['manage_routine', 'read_calendar']));
    expect(names({ channel: 'telegram', scope: 'full' })).not.toContain('manage_routine');
    expect(names({ channel: 'telegram', scope: 'full' })).toContain('read_calendar');
    expect(names({ channel: 'telegram', scope: 'guest' })).not.toContain('read_calendar');
    expect(names({ channel: 'telegram', scope: 'guest' })).toContain('generate_image');
  });

  it('через настоящий MCP-сервер с гостевым токеном: календаря нет в списке, вызов — отказ', async () => {
    const { ctrl, tools } = makeController();
    const server = (ctrl as any).makeServer(bearer({ channel: 'telegram', scope: 'guest' }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'spec', version: '1.0.0' });
    await client.connect(clientSide);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain('read_calendar');
      expect(names).toContain('generate_image');
      const r: any = await client.callTool({ name: 'read_calendar', arguments: {} });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toEqual({ ok: false, error: GUEST_DENIAL });
      expect(tools.executeTool).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('listTools без аргумента — прежний полный список веба', () => {
    const { ctrl } = makeController();
    expect(ctrl.listTools().map((t: any) => t.name)).toContain('manage_routine');
  });
});

// Задача 23: метка хода из подписи — четвёртым аргументом в executeTool; по ней
// generate_video пишет video_jobs.chat_turn_id. Поле аргументов пишет модель —
// метка только из токена.
describe('инструменты Linkeon: метка хода из токена', () => {
  const TURN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  it('метка из токена уходит в executeTool', async () => {
    const { ctrl, tools } = makeController();
    await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest', turn: TURN }), 'generate_video', { prompt: 'кот' });
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'generate_video', { prompt: 'кот' }, { turn: TURN });
  });

  it('без метки в токене — { turn: null }', async () => {
    const { ctrl, tools } = makeController();
    await ctrl.callTool(bearer({}), 'generate_video', { prompt: 'кот' });
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'generate_video', { prompt: 'кот' }, { turn: null });
  });

  it('turn в аргументах модели ничего не значит', async () => {
    const { ctrl, tools } = makeController();
    await ctrl.callTool(bearer({}), 'generate_video', { prompt: 'кот', turn: TURN });
    expect(tools.executeTool.mock.calls[0][3]).toEqual({ turn: null });
  });
});
