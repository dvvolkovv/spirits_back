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

  it('сбой чтения после удачного — последнее удачное значение, сбой кэшируется на 5 секунд', async () => {
    const pg = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ value: 'on' }] })
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ rows: [{ value: 'owner' }] }) };
    const s = new TgRelaySettings(pg as any);
    (s as any).logger = { warn: jest.fn() };
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await s.mode()).toBe('on');
    now.mockReturnValue(1_031_000);
    expect(await s.mode()).toBe('on');
    expect(pg.query).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_031_000 + 4_000);
    expect(await s.mode()).toBe('on');
    expect(pg.query).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_031_000 + 6_000);
    expect(await s.mode()).toBe('owner');
    expect(pg.query).toHaveBeenCalledTimes(3);
  });

  it('сбой, а удачного чтения ещё не было, — off, и через 5 секунд пробуем снова', async () => {
    const pg = { query: jest.fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ rows: [{ value: 'on' }] }) };
    const s = new TgRelaySettings(pg as any);
    (s as any).logger = { warn: jest.fn() };
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await s.mode()).toBe('off');
    now.mockReturnValue(1_004_000);
    expect(await s.mode()).toBe('off');
    expect(pg.query).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_006_000);
    expect(await s.mode()).toBe('on');
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('незнакомое значение — предупреждение, одно на значение, а не на каждое чтение', async () => {
    const pg = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ value: 'всё' }] })
      .mockResolvedValueOnce({ rows: [{ value: 'всё' }] })
      .mockResolvedValueOnce({ rows: [{ value: true }] }) };
    const s = new TgRelaySettings(pg as any);
    const warn = jest.fn();
    (s as any).logger = { warn };
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await s.mode()).toBe('off');
    now.mockReturnValue(1_031_000);
    expect(await s.mode()).toBe('off');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('всё');
    now.mockReturnValue(1_062_000);
    expect(await s.mode()).toBe('off');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain('true');
  });

  it('строки нет — off без предупреждения', async () => {
    const pg = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const s = new TgRelaySettings(pg as any);
    const warn = jest.fn();
    (s as any).logger = { warn };
    expect(await s.mode()).toBe('off');
    expect(warn).not.toHaveBeenCalled();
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

describe('calendarMode — карточки и напоминания в Telegram', () => {
  afterEach(() => jest.restoreAllMocks());
  const make = (rows: any[]) => {
    const pg = { query: jest.fn(async (_sql: string, _p?: any[]) => ({ rows })) };
    const s = new TgRelaySettings(pg as any);
    (s as any).logger = { warn: jest.fn() };
    return { s, pg };
  };

  it('on — только явным значением; нет строки или незнакомое — off', async () => {
    expect(await make([{ value: 'on' }]).s.calendarMode()).toBe('on');
    expect(await make([]).s.calendarMode()).toBe('off');
    expect(await make([{ value: 'owner' }]).s.calendarMode()).toBe('off');
    expect(await make([{ value: true }]).s.calendarMode()).toBe('off');
  });

  it('свой кеш: режим релея и режим календаря друг друга не подменяют', async () => {
    const pg = { query: jest.fn(async (sql: string, p?: any[]) => ({
      rows: [{ value: `${sql} ${p ?? ''}`.includes('tg_calendar_mode') ? 'on' : 'owner' }],
    })) };
    const s = new TgRelaySettings(pg as any);
    expect([await s.mode(), await s.calendarMode(), await s.mode(), await s.calendarMode()]).toEqual(['owner', 'on', 'owner', 'on']);
    expect(pg.query).toHaveBeenCalledTimes(2);
  });

  it('сбой базы без удачного чтения — off', async () => {
    const s = new TgRelaySettings({ query: jest.fn().mockRejectedValue(new Error('нет связи')) } as any);
    (s as any).logger = { warn: jest.fn() };
    expect(await s.calendarMode()).toBe('off');
  });
});
