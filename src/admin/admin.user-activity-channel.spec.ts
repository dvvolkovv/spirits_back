import * as fs from 'fs';
import * as path from 'path';

/**
 * getUserActivity складывает веб (custom_chat_history) и Telegram
 * (tg_bot_messages). Личка с 2026-12 пишется в обе (спека
 * 2026-12-25-tg-bot-via-relay, 1а) — веб-ветки обязаны брать только веб.
 */
const src = fs.readFileSync(path.join(__dirname, 'admin.service.ts'), 'utf8');

function methodBody(name: string): string {
  const start = src.indexOf(`  async ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const rest = src.slice(start + 10);
  const next = rest.search(/\n  (?:private |public |protected )?(?:async )?[A-Za-z_]+\(/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('getUserActivity: строки лички не считаются дважды', () => {
  it('обе веб-ветки фильтруют channel IS NULL', () => {
    const webBranches = methodBody('getUserActivity')
      .split('UNION ALL')
      .filter((part) => /FROM custom_chat_history/.test(part));
    expect(webBranches).toHaveLength(2);
    for (const b of webBranches) expect(b).toMatch(/channel IS NULL/);
  });
});
