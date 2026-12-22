jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('../common/telegram-alert', () => ({ sendTelegramPayload: jest.fn(async () => undefined) }));
import axios from 'axios';
import { sendTelegramPayload } from '../common/telegram-alert';
import { RelayQwenMonitorService, humanDuration, readRelayFallback, relayFallbackAlertText, relayFallbackVerdict } from './relay-qwen-monitor.service';

const get = (axios as any).get as jest.Mock;
const send = sendTelegramPayload as unknown as jest.Mock;
const NOW = 10_000_000;
/** Релей до выката Kimi: только поле qwen. */
const q = (o: any) => ({ status: 'ok', qwen: { enabled: true, ok: 0, failed: 0, windowMs: 900000, breakerOpenUntil: 0, ...o } });
/** Новый релей: поле fallback по всем запасным (и прежнее qwen рядом). */
const fb = (o: any = {}, qwen: any = {}, kimi: any = {}) => ({
  status: 'ok',
  fallback: {
    windowMs: 900000, breakerOpenUntil: 0, lastOpenedAt: 0, lastClaudeOkAt: 0, ...o,
    providers: {
      qwen: { enabled: true, ok: 0, failed: 0, downUntil: 0, ...qwen },
      kimi: { enabled: true, ok: 0, failed: 0, downUntil: 0, ...kimi },
    },
  },
  qwen: { enabled: true, ok: 0, failed: 0, windowMs: 900000, breakerOpenUntil: 0, lastOpenedAt: 0, lastClaudeOkAt: 0 },
});
const text = (h: any) => relayFallbackAlertText(readRelayFallback(h)!);

describe('readRelayFallback', () => {
  it('новое поле fallback — оба запасных', () => {
    const r = readRelayFallback(fb({ lastOpenedAt: 5 }, { ok: 2 }, { failed: 1 }))!;
    expect(r.providers.qwen).toMatchObject({ enabled: true, ok: 2, failed: 0 });
    expect(r.providers.kimi).toMatchObject({ enabled: true, ok: 0, failed: 1 });
    expect(r.lastOpenedAt).toBe(5);
  });
  it('старый релей — только qwen', () => {
    const r = readRelayFallback(q({ ok: 3 }))!;
    expect(r.providers).toEqual({ qwen: { enabled: true, ok: 3, failed: 0 } });
    expect(r.lastClaudeOkAt).toBeUndefined();
  });
  it('fallback важнее прежнего qwen', () => {
    const h = { ...fb({}, {}, { ok: 4 }), qwen: { enabled: true, ok: 99, failed: 0, windowMs: 900000, breakerOpenUntil: 0 } };
    expect(readRelayFallback(h)!.providers.kimi!.ok).toBe(4);
    expect(readRelayFallback(h)!.providers.qwen!.ok).toBe(0);
  });
  it('нет ни того, ни другого — null', () => {
    expect(readRelayFallback({ status: 'ok' })).toBeNull();
    expect(readRelayFallback(null)).toBeNull();
  });
});

describe('relayFallbackVerdict', () => {
  it('старый релей без запасного пути или нет ответа — unknown', () => {
    expect(relayFallbackVerdict({ status: 'ok' }, NOW)).toBe('unknown');
    expect(relayFallbackVerdict(null, NOW)).toBe('unknown');
  });
  it('окно открыто — active', () => expect(relayFallbackVerdict(q({ breakerOpenUntil: NOW + 1 }), NOW)).toBe('active'));
  it('были аварийные ходы за окно — active', () => expect(relayFallbackVerdict(q({ ok: 2 }), NOW)).toBe('active'));
  it('только ошибки запасных — active', () => expect(relayFallbackVerdict(q({ ok: 0, failed: 2 }), NOW)).toBe('active'));
  it('тихо — idle', () => expect(relayFallbackVerdict(q({}), NOW)).toBe('idle'));
  it('окно истекло само, Claude после сбоя ни разу не ответил — active (без ложного отбоя)', () => {
    expect(relayFallbackVerdict(q({ breakerOpenUntil: 0, lastOpenedAt: NOW - 600_000, lastClaudeOkAt: 0 }), NOW)).toBe('active');
  });
  it('Claude ответил после последнего открытия окна — idle', () => {
    expect(relayFallbackVerdict(q({ breakerOpenUntil: 0, lastOpenedAt: NOW - 600_000, lastClaudeOkAt: NOW - 500_000 }), NOW)).toBe('idle');
  });
  it('рестарт релея (все нули, поле lastClaudeOkAt есть) — unknown, не idle', () => {
    expect(relayFallbackVerdict(q({ lastOpenedAt: 0, lastClaudeOkAt: 0 }), NOW)).toBe('unknown');
  });
  it('старый релей без поля lastClaudeOkAt вовсе, нули — idle, как раньше', () => {
    const health = { status: 'ok', qwen: { enabled: true, ok: 0, failed: 0, windowMs: 900000, breakerOpenUntil: 0 } };
    expect(relayFallbackVerdict(health, NOW)).toBe('idle');
  });
  it('новый релей: отвечал только Kimi — active', () => expect(relayFallbackVerdict(fb({}, {}, { ok: 1 }), NOW)).toBe('active'));
  it('новый релей: рестарт (всё по нулям) — unknown', () => expect(relayFallbackVerdict(fb(), NOW)).toBe('unknown'));
  it('новый релей: Claude ответил после сбоя — idle', () => {
    expect(relayFallbackVerdict(fb({ lastOpenedAt: NOW - 600_000, lastClaudeOkAt: NOW - 500_000 }), NOW)).toBe('idle');
  });
});

describe('relayFallbackAlertText', () => {
  it('счётчики по провайдерам и минуты окна; без обратных кавычек в HTML', () => {
    const t = text(fb({ breakerOpenUntil: NOW + 1 }, { failed: 2 }, { ok: 4 }));
    expect(t).toContain('ассистенты отвечают через запасные');
    // Та же строка, что в алерте CLI (fallbackAlertLine): окно — в начале, а не хвостом.
    expect(t).toContain('\nЗапасные за 15 мин: Qwen — ответов 0, ошибок 2; Kimi — ответов 4, ошибок 0; Codex — не настроен.\n');
    expect(t).toContain('<code>claude</code>');
    expect(t).not.toContain('`');
  });
  it('без ключа Kimi — «не настроен», и «за 15 мин» к нему не цепляется', () => {
    const t = text(fb({}, { ok: 1 }, { enabled: false }));
    expect(t).toContain('Запасные за 15 мин: Qwen — ответов 1, ошибок 0; Kimi — не настроен; Codex — не настроен.');
    expect(t).not.toContain('не настроен за');
  });
  it('ответов ноль, ошибки есть — запасные тоже не отвечают', () => {
    const t = text(fb({}, { failed: 1 }, { failed: 2 }));
    expect(t).toContain('Claude недоступен, запасные тоже не отвечают');
    expect(t).not.toContain('отвечают через запасные');
  });
  it('старый релей — строка Qwen', () => {
    const t = text(q({ ok: 5, failed: 1 }));
    expect(t).toContain('Запасные за 15 мин: Qwen — ответов 5, ошибок 1; Kimi — не настроен; Codex — не настроен.');
  });
  it('Codex в счётчиках релея — строка про Codex', () => {
    const h = fb();
    (h.fallback.providers as any).codex = { enabled: true, ok: 1, failed: 0, downUntil: 0 };
    expect(text(h)).toContain('Codex — ответов 1, ошибок 0');
  });
  it('активность только по «Claude не отвечал с момента сбоя» — отдельный текст без счётчиков', () => {
    const t = text(q({ ok: 0, failed: 0, breakerOpenUntil: 0, lastOpenedAt: NOW - 600_000, lastClaudeOkAt: 0 }));
    expect(t).toContain('Claude не отвечал с момента сбоя');
    expect(t).toContain('запасные за 15 мин не понадобились');
    expect(t).toContain('<code>claude</code>');
    expect(t).not.toContain('ответов');
  });
});

describe('RelayQwenMonitorService.check', () => {
  const OLD = { tok: process.env.TELEGRAM_BOT_TOKEN, chat: process.env.TELEGRAM_CHAT_ID };
  // Две строки журнала: сам алерт и начало эпизода (updated_at у первой
  // двигается на каждом напоминании, поэтому начало живёт отдельно).
  let states: Record<string, { alerted: boolean; updated_at: Date }>;
  const pg = {
    query: jest.fn(async (sql: string, params?: any[]) => {
      const comp = String(params?.[0] ?? '');
      if (sql.startsWith('SELECT alerted')) {
        const st = states[comp];
        return { rows: st ? [{ alerted: st.alerted, updated_at: st.updated_at }] : [] };
      }
      // Перенос начала эпизода (setAt) пишет заданное время, а не now().
      if (/VALUES \(\$1,true,\$2\)/.test(sql)) {
        states[comp] = { alerted: true, updated_at: params?.[1] };
        return { rows: [] };
      }
      states[comp] = { alerted: params?.[1] === true, updated_at: new Date(NOW) };
      return { rows: [] };
    }),
  };
  const COMP = 'relay_qwen_fallback';
  const SINCE = 'relay_qwen_fallback_since';
  /** Эпизод идёт: алерт был ago мс назад, начало — startedAgo мс назад. */
  const episode = (ago: number, startedAgo = ago) => {
    states[COMP] = { alerted: true, updated_at: new Date(NOW - ago) };
    states[SINCE] = { alerted: true, updated_at: new Date(NOW - startedAgo) };
  };
  const alertedNow = () => states[COMP]?.alerted === true;
  beforeEach(() => {
    states = {}; get.mockReset(); send.mockClear(); pg.query.mockClear();
    process.env.TELEGRAM_BOT_TOKEN = 't'; process.env.TELEGRAM_CHAT_ID = 'c';
  });
  afterAll(() => { process.env.TELEGRAM_BOT_TOKEN = OLD.tok; process.env.TELEGRAM_CHAT_ID = OLD.chat; });

  it('active впервые — алерт и отметка', async () => {
    get.mockResolvedValue({ data: q({ ok: 3 }) });
    expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('active');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].text).toContain('Релей: Claude недоступен');
    expect(alertedNow()).toBe(true);
  });
  it('новый релей: active через Kimi — в алерте его счётчики', async () => {
    get.mockResolvedValue({ data: fb({}, {}, { ok: 3 }) });
    expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('active');
    expect(send.mock.calls[0][0].text).toContain('Kimi — ответов 3, ошибок 0');
  });
  it('active повторно, кулдаун не вышел — без повтора алерта', async () => {
    episode(30 * 60_000);
    get.mockResolvedValue({ data: q({ ok: 3 }) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(send).not.toHaveBeenCalled();
  });
  it('idle после алерта — отбой', async () => {
    episode(30 * 60_000);
    get.mockResolvedValue({ data: q({}) });
    expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('idle');
    expect(send.mock.calls[0][0].text).toContain('Claude снова отвечает');
    expect(send.mock.calls[0][0].text).toContain('Запасные за последние 15 мин не понадобились');
    expect(alertedNow()).toBe(false);
  });
  it('рестарт релея при висящем алерте — unknown, без ложного отбоя', async () => {
    episode(30 * 60_000);
    get.mockResolvedValue({ data: q({ lastOpenedAt: 0, lastClaudeOkAt: 0 }) });
    expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('unknown');
    expect(send).not.toHaveBeenCalled();
    expect(alertedNow()).toBe(true);
  });
  it('/health недоступен — ничего не шлёт', async () => {
    get.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('unknown');
    expect(send).not.toHaveBeenCalled();
  });
  // test.linkeon.io: AGENT_URL там указывает на боевой релей — без выключателя
  // test дублировал бы алерты прода.
  it('RELAY_QWEN_MONITOR=off — unknown без чтения /health и БД', async () => {
    process.env.RELAY_QWEN_MONITOR = 'off';
    try {
      expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('unknown');
      expect(get).not.toHaveBeenCalled();
      expect(pg.query).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      delete process.env.RELAY_QWEN_MONITOR;
    }
  });
  // ⚠️ 14–15.12.2026: первый алерт ушёл в 12:15 и больше сторож не сказал
  // ничего — запасные держали ответы СУТКИ, и узнали мы об этом из обращения
  // пользователя про деньги. Один алерт на эпизод — не сторож.
  it('active повторно, кулдаун вышел — напоминание с длительностью аварии', async () => {
    episode(4 * 3600_000, 26 * 3600_000);
    get.mockResolvedValue({ data: fb({}, {}, { ok: 3 }) });
    expect(await new RelayQwenMonitorService(pg as any).check(NOW)).toBe('active');
    expect(send).toHaveBeenCalledTimes(1);
    const t = send.mock.calls[0][0].text;
    expect(t).toContain('Claude всё ещё недоступен уже 26 ч');
    expect(t).toContain('Kimi — ответов 3, ошибок 0');
    expect(t).toContain('по запасной формуле');
    // Отметка алерта сдвинулась (следующее напоминание — через кулдаун),
    // а начало эпизода осталось прежним.
    expect(states[COMP].updated_at.getTime()).toBe(NOW);
    expect(states[SINCE].updated_at.getTime()).toBe(NOW - 26 * 3600_000);
  });
  it('напоминание без известного начала эпизода — без выдуманной длительности', async () => {
    states[COMP] = { alerted: true, updated_at: new Date(NOW - 4 * 3600_000) };
    get.mockResolvedValue({ data: fb({}, {}, { ok: 1 }) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(send.mock.calls[0][0].text).toContain('Claude всё ещё недоступен</b>');
    expect(send.mock.calls[0][0].text).not.toContain('уже');
  });
  it('первый алерт помечает начало эпизода', async () => {
    get.mockResolvedValue({ data: q({ ok: 3 }) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(states[SINCE]).toEqual({ alerted: true, updated_at: new Date(NOW) });
  });
  it('отбой снимает и отметку начала эпизода', async () => {
    episode(30 * 60_000);
    get.mockResolvedValue({ data: q({}) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(alertedNow()).toBe(false);
    expect(states[SINCE].alerted).toBe(false);
  });
  // Бэклог b845f01a: жалоба про дорогие ответы приходит и после отбоя —
  // ИИ-поддержка (relay-incident.ts) должна видеть, с какого по какое время
  // шла авария, а SINCE отбой сбрасывает.
  it('отбой переносит начало эпизода в LAST_SINCE, конец — время отбоя', async () => {
    episode(30 * 60_000, 26 * 3600_000);
    get.mockResolvedValue({ data: q({}) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(states['relay_qwen_fallback_last_since']).toEqual({ alerted: true, updated_at: new Date(NOW - 26 * 3600_000) });
    expect(states[COMP]).toEqual({ alerted: false, updated_at: new Date(NOW) });
  });
  it('новая авария снимает начало прошлой (LAST_SINCE)', async () => {
    states['relay_qwen_fallback_last_since'] = { alerted: true, updated_at: new Date(NOW - 7 * 24 * 3600_000) };
    get.mockResolvedValue({ data: q({ ok: 3 }) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(states['relay_qwen_fallback_last_since'].alerted).toBe(false);
  });
  it('отбой без известного начала — LAST_SINCE не трогает', async () => {
    states[COMP] = { alerted: true, updated_at: new Date(NOW - 30 * 60_000) };
    get.mockResolvedValue({ data: q({}) });
    await new RelayQwenMonitorService(pg as any).check(NOW);
    expect(states['relay_qwen_fallback_last_since']).toBeUndefined();
  });
  it('сбой чтения monitor_alert_state — считать не алертили, не падать', async () => {
    get.mockResolvedValue({ data: q({ ok: 3 }) });
    const brokenPg = { query: jest.fn(async () => { throw new Error('connection lost'); }) };
    await expect(new RelayQwenMonitorService(brokenPg as any).check(NOW)).resolves.toBe('active');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('humanDuration', () => {
  it('минуты, часы и часы с минутами', () => {
    expect(humanDuration(45 * 60_000)).toBe('45 мин');
    expect(humanDuration(3 * 3600_000)).toBe('3 ч');
    expect(humanDuration(26 * 3600_000 + 15 * 60_000)).toBe('26 ч 15 мин');
  });
  it('ноль и отрицательное — без мусора', () => {
    expect(humanDuration(0)).toBe('0 мин');
    expect(humanDuration(-5000)).toBe('0 мин');
  });
});
