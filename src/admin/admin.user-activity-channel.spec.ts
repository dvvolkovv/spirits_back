import { AdminService } from './admin.service';

/**
 * getUserActivity складывает веб (custom_chat_history) и Telegram
 * (tg_bot_messages). Личка с 2026-12 пишется в обе (спека
 * 2026-12-25-tg-bot-via-relay, 1а) — веб-ветки обязаны брать только веб.
 *
 * Проверяем SQL, который метод реально отправляет, без SQL-комментариев:
 * комментарии над условиями сами содержат «channel IS NULL», и разбор
 * исходника проходил даже без условий.
 */

/** Подставной pg: запоминает запросы и отдаёт заготовленные ответы. */
function fakePg(rows: Record<string, any[]> = {}) {
  const calls: string[] = [];
  return {
    calls,
    async query(sql: string, _params: any[] = []) {
      calls.push(sql);
      for (const [needle, value] of Object.entries(rows)) {
        if (sql.includes(needle)) return { rows: value };
      }
      return { rows: [] };
    },
  };
}

/** Без профиля метод возвращается раньше запросов к ленте. */
const PROFILE_ROW = [{
  phone: '70005550007',
  registered_at: '2026-06-10T14:17:31Z',
  balance: '0',
  email: null,
  isadmin: false,
  preferred_agent: null,
  paid_count: 0,
  paid_rub: '0',
  referral_leader_name: null,
  spent_total: '0',
  spent_period: '0',
  last_active: null,
}];

const stripSqlComments = (sql: string) => sql.replace(/--[^\n]*/g, '');

describe('getUserActivity: строки лички не считаются дважды', () => {
  it('оба запроса к ленте фильтруют channel IS NULL', async () => {
    const pg = fakePg({ 'FROM ai_profiles_consolidated a': PROFILE_ROW });
    await new AdminService(pg as any).getUserActivity('70005550007');

    const feed = pg.calls.map(stripSqlComments).filter((s) => /FROM custom_chat_history\b/.test(s));
    // Дневной ряд и «Последние сообщения».
    expect(feed).toHaveLength(2);
    for (const sql of feed) expect(sql).toMatch(/\bAND\s+(?:c\.)?channel IS NULL\b/);
  });
});
