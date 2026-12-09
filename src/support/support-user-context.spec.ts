jest.mock('@napi-rs/canvas', () => ({
  createCanvas: jest.fn(),
  loadImage: jest.fn(),
  GlobalFonts: { register: jest.fn() },
}));
import { SupportService } from './support.service';

/// get_user_context уходит модели ИИ-поддержки. Идентификатор аккаунта (у
/// телефонных пользователей — номер) ей не нужен и не передаётся (спека
/// 2026-10-26-mcp-turn-token-design.md); имя, почта, баланс и язык остаются.
describe('ИИ-поддержка: get_user_context без идентификатора аккаунта', () => {
  const ROW = {
    user_id: '79030169187',
    tokens: '1200',
    email: 'user@example.com',
    preferred_agent: '12',
    profile_data: { name: 'Дмитрий', family_name: 'В.', language: 'en' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: null,
    isadmin: false,
  };

  it('имя, почта, баланс и язык — есть; user_id и номера — нет', async () => {
    const svc = new SupportService({ query: jest.fn(async () => ({ rows: [ROW] })) } as any);
    const out = await (svc as any).executeTool('t-1', '79030169187', 'get_user_context', {});
    expect(out).not.toHaveProperty('user_id');
    expect(JSON.stringify(out)).not.toContain('79030169187');
    expect(out).toMatchObject({ tokens: 1200, email: 'user@example.com', name: 'Дмитрий', language: 'en' });
  });
});

/// Точки «Чистого листа» и «Очистить чат» в контексте поддержки (бэклог
/// f5f3d417). 17.11 поддержка не знала о точке и эскалировала тикет 7a348750
/// («ассистент всё забыл») с неверным выводом — сбоя не было.
describe('ИИ-поддержка: точки отсчёта памяти ассистентов', () => {
  const ROW = {
    user_id: '79030169187',
    tokens: '1200',
    email: null,
    preferred_agent: '12',
    profile_data: { name: 'Дмитрий', language: 'ru' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: null,
    isadmin: false,
  };
  const RESETS = [
    { assistant_id: '12', name: 'Роман', reset_at: new Date('2026-12-09T08:00:00Z'), before: 14 },
    { assistant_id: '22', name: 'Кира', reset_at: new Date('2026-12-01T10:30:00Z'), before: 0 },
  ];
  const pg = (resets: () => Promise<any>) => ({
    query: jest.fn(async (sql: string, _params?: unknown[]) => (sql.includes('chat_context_resets') ? resets() : { rows: [ROW] })),
  });

  it('get_user_context отдаёт точки: ассистент, время, сколько сообщений до точки — без номера', async () => {
    const svc = new SupportService(pg(async () => ({ rows: RESETS })) as any);
    const out = await (svc as any).executeTool('t-1', '79030169187', 'get_user_context', {});
    expect(out.context_resets).toEqual([
      { assistant: 'Роман', assistant_id: '12', reset_at: '2026-12-09T08:00:00.000Z', messages_before_reset: 14 },
      { assistant: 'Кира', assistant_id: '22', reset_at: '2026-12-01T10:30:00.000Z', messages_before_reset: 0 },
    ]);
    expect(JSON.stringify(out)).not.toContain('79030169187');
  });

  it('имя — display_name ассистента или имя своего ассистента владельца (SQL)', async () => {
    const p = pg(async () => ({ rows: [] }));
    const svc = new SupportService(p as any);
    await (svc as any).executeTool('t-1', '79030169187', 'get_user_context', {});
    const sql = String(p.query.mock.calls.find((c: any[]) => String(c[0]).includes('chat_context_resets'))![0]);
    expect(sql).toContain('COALESCE(a.display_name, a.name, ca.name)');
    expect(sql).toMatch(/LEFT JOIN custom_agents ca ON r\.assistant_id = 'custom:' \|\| ca\.id::text AND ca\.owner_user_id = r\.user_id/);
  });

  it('точек нет — пустой список', async () => {
    const svc = new SupportService(pg(async () => ({ rows: [] })) as any);
    const out = await (svc as any).executeTool('t-1', '79030169187', 'get_user_context', {});
    expect(out.context_resets).toEqual([]);
  });

  it('сбой чтения точек — контекст остальное отдаёт, точки null', async () => {
    const svc = new SupportService(pg(async () => { throw new Error('relation does not exist'); }) as any);
    const out = await (svc as any).executeTool('t-1', '79030169187', 'get_user_context', {});
    expect(out).toMatchObject({ tokens: 1200, name: 'Дмитрий' });
    expect(out.context_resets).toBeNull();
  });

  const prompt = (profile: any) =>
    (new SupportService({ query: async () => ({ rows: [] }) } as any) as any).buildSystemPrompt(profile, undefined);

  it('правило «ассистент забыл» — кнопками на языке пользователя', () => {
    const ru = prompt({ language: 'ru' });
    expect(ru).toContain('ассистент всё забыл');
    expect(ru).toContain('«Чистый лист»');
    expect(ru).toContain('«Очистить чат»');
    expect(ru).toContain('это не сбой');
    const en = prompt({ language: 'en' });
    expect(en).toContain('«Fresh start»');
    expect(en).toContain('«Clear chat»');
  });

  it('точки — строкой в КОНТЕКСТЕ ЮЗЕРА; нет точек — нет строки', () => {
    const withResets = prompt({
      language: 'ru',
      context_resets: [
        { assistant: 'Роман', assistant_id: '12', reset_at: '2026-12-09T08:00:00.000Z', messages_before_reset: 14 },
        { assistant: null, assistant_id: 'custom:3f2b8c1e-9d4a-4e6b-8a7c-1b2d3e4f5a6b', reset_at: '2026-12-01T10:30:00.000Z', messages_before_reset: 0 },
      ],
    });
    const ctx = withResets.slice(withResets.indexOf('КОНТЕКСТ ЮЗЕРА'));
    expect(ctx).toContain('Точки отсчёта памяти: Роман — 2026-12-09T08:00:00.000Z, до точки сообщений: 14; свой ассистент — 2026-12-01T10:30:00.000Z, до точки сообщений: 0.');
    expect(prompt({ language: 'ru', context_resets: [] })).not.toContain('Точки отсчёта памяти:');
    expect(prompt({ language: 'ru', context_resets: null })).not.toContain('Точки отсчёта памяти:');
  });
});
