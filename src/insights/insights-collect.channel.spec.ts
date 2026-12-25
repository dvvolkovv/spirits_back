import { InsightsCollectService } from './insights-collect.service';

describe('«Затыки недели»: веб-разговоры без строк лички', () => {
  it('web() берёт из ленты только веб — личку собирает telegram()', async () => {
    const pg = { query: jest.fn(async () => ({ rows: [] })) };
    const svc = Object.create(InsightsCollectService.prototype);
    (svc as any).pg = pg;
    await (svc as any).web([new Date(0), new Date()], new Map());
    const sql = String((pg.query as jest.Mock).mock.calls[0][0]);
    expect(sql).toMatch(/FROM custom_chat_history h/);
    expect(sql).toMatch(/h\.channel IS NULL/);
  });
});
