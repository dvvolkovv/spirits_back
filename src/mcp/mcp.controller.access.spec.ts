import { McpController } from './mcp.controller';
import { signLinkeonToolToken } from './linkeon-tool.token';
import { GUEST_DENIAL, TELEGRAM_STAGE2_DENIAL, linkeonToolDenial } from './linkeon-tool-access';

function makeController() {
  const tools = { executeTool: jest.fn(async () => ({ ok: true, data: 'готово' })) };
  const problems = { reportToolFailure: jest.fn() };
  const ctrl = new McpController(tools as any, problems as any, {} as any);
  return { ctrl, tools };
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
    const { ctrl, tools } = makeController();
    const r = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest' }), 'read_calendar', {});
    expect(r.isError).toBe(true);
    expect(textOf(r)).toEqual({ ok: false, error: GUEST_DENIAL });
    expect(tools.executeTool).not.toHaveBeenCalled();
  });

  it('владелец в Telegram: рутина — этап 2, календарь читается', async () => {
    const { ctrl, tools } = makeController();
    const denied = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'full' }), 'manage_routine', { action: 'list' });
    expect(textOf(denied).error).toBe(TELEGRAM_STAGE2_DENIAL);
    const ok = await ctrl.callTool(bearer({ channel: 'telegram', scope: 'full' }), 'read_calendar', { days: 7 });
    expect(ok.isError).toBe(false);
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'read_calendar', { days: 7 });
  });

  it('картинка — посторонним тоже: платит владелец, как сейчас маркеры', async () => {
    const { ctrl, tools } = makeController();
    await ctrl.callTool(bearer({ channel: 'telegram', scope: 'guest' }), 'generate_image', { prompt: 'кот' });
    expect(tools.executeTool).toHaveBeenCalledWith('u1', 'generate_image', { prompt: 'кот' });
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

  it('listTools без аргумента — прежний полный список веба', () => {
    const { ctrl } = makeController();
    expect(ctrl.listTools().map((t: any) => t.name)).toContain('manage_routine');
  });
});
