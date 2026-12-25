import * as fs from 'fs';
import * as path from 'path';
import { CHAT_HISTORY_CHANNEL_MIGRATION, ChatHistoryChannelSchema } from './chat-history-channel.schema';

const SQL = fs.readFileSync(path.join(__dirname, 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION), 'utf8');

describe('миграция custom_chat_history.channel', () => {
  it('один DO: advisory lock, lock_timeout и ALTER только при отсутствии колонки', () => {
    expect(SQL).toMatch(/DO \$\$/);
    expect(SQL).toMatch(/pg_advisory_xact_lock\(hashtext\('chat\/001_custom_chat_history_channel'\)\)/);
    expect(SQL).toMatch(/set_config\('lock_timeout', '5s', true\)/);
    expect(SQL).toMatch(/table_schema = current_schema\(\)/);
    expect(SQL).toMatch(/column_name = 'channel'/);
    expect(SQL).toMatch(/ADD COLUMN channel varchar\(16\)/);
    expect(SQL).not.toMatch(/CREATE INDEX/);
  });

  it('onModuleInit применяет файл', async () => {
    const pg = { query: jest.fn(async () => ({ rows: [] })) };
    await new ChatHistoryChannelSchema(pg as any).onModuleInit();
    expect(pg.query).toHaveBeenCalledWith(SQL);
  });

  it('сбой миграции не глотается — без колонки приложение не стартует', async () => {
    const pg = { query: jest.fn(async () => { throw new Error('canceling statement due to lock timeout'); }) };
    await expect(new ChatHistoryChannelSchema(pg as any).onModuleInit()).rejects.toThrow('lock timeout');
  });
});
