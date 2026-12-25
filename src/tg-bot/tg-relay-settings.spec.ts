import { TgRelaySettings, relayRouteFor } from './tg-relay-settings';

describe('путь хода по режиму', () => {
  it.each([
    ['off', true, 'legacy'], ['off', false, 'legacy'],
    ['owner', true, 'relay'], ['owner', false, 'legacy'],
    ['on', true, 'relay'], ['on', false, 'relay'],
  ] as const)('%s, личное=%s → %s', (mode, personal, route) => {
    expect(relayRouteFor(mode, personal)).toBe(route);
  });
});

describe('TgRelaySettings', () => {
  afterEach(() => jest.restoreAllMocks());

  it('нет строки или незнакомое значение — off', async () => {
    const pg = { query: jest.fn().mockResolvedValueOnce({ rows: [] }) };
    expect(await new TgRelaySettings(pg as any).mode()).toBe('off');
    const pg2 = { query: jest.fn().mockResolvedValueOnce({ rows: [{ value: 'всё' }] }) };
    expect(await new TgRelaySettings(pg2 as any).mode()).toBe('off');
  });

  it('сбой базы (таблицы ещё нет) — off, старый путь', async () => {
    const pg = { query: jest.fn().mockRejectedValue(new Error('relation "tg_bot_settings" does not exist')) };
    expect(await new TgRelaySettings(pg as any).mode()).toBe('off');
  });

  it('кэш 30 секунд', async () => {
    const pg = { query: jest.fn().mockResolvedValue({ rows: [{ value: 'on' }] }) };
    const s = new TgRelaySettings(pg as any);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await s.mode()).toBe('on');
    now.mockReturnValue(1_000_000 + 29_000);
    await s.mode();
    expect(pg.query).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 31_000);
    await s.mode();
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('claim — первый получает true, второй false', async () => {
    const pg = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ key: 'k' }] })
      .mockResolvedValueOnce({ rows: [] }) };
    const s = new TgRelaySettings(pg as any);
    expect(await s.claim('k', { state: 'migrating' })).toBe(true);
    expect(await s.claim('k', { state: 'migrating' })).toBe(false);
    expect(String(pg.query.mock.calls[0][0])).toMatch(/ON CONFLICT \(key\) DO NOTHING RETURNING key/);
  });
});
