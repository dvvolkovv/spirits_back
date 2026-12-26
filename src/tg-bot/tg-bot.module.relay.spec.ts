import * as fs from 'fs';
import * as path from 'path';

const mod = fs.readFileSync(path.join(__dirname, 'tg-bot.module.ts'), 'utf8');
const svc = fs.readFileSync(path.join(__dirname, 'tg-bot.service.ts'), 'utf8');

describe('модуль бота: ход через релей подключён', () => {
  it('ChatModule в imports, TgRelaySettings и TgRelayTurnService в providers', () => {
    expect(mod).toMatch(/imports:\s*\[[\s\S]*ChatModule[\s\S]*\]/);
    expect(mod).toMatch(/providers:\s*\[[\s\S]*TgRelaySettings[\s\S]*TgRelayTurnService[\s\S]*\]/);
  });
  it('миграция 005 при старте и предупреждение без relayTurn', () => {
    expect(svc).toMatch(/applyMigration\('005_tg_bot_settings\.sql'\)/);
    expect(svc).toMatch(/if \(!this\.relayTurn\)/);
  });
});
