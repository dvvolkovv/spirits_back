import * as fs from 'fs';
import * as path from 'path';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { CHAT_HISTORY_CHANNEL_MIGRATION, ChatHistoryChannelSchema } from './chat-history-channel.schema';
import { ChatModule } from './chat.module';

const SQL = fs.readFileSync(path.join(__dirname, 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION), 'utf8');

describe('миграция custom_chat_history.channel', () => {
  it('один DO: advisory lock, lock_timeout и ALTER только при отсутствии колонки', () => {
    expect(SQL).toMatch(/DO \$\$/);
    expect(SQL).toMatch(/pg_advisory_xact_lock\(hashtext\('chat\/001_custom_chat_history_channel'\)\)/);
    expect(SQL).toMatch(/set_config\('lock_timeout', '5s', true\)/);
    expect(SQL).toMatch(/FROM pg_attribute\s+WHERE attrelid = 'custom_chat_history'::regclass AND attname = 'channel' AND NOT attisdropped/);
    expect(SQL).toMatch(/ADD COLUMN IF NOT EXISTS channel varchar\(16\)/);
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

  // Забытый провайдер старт не уронит: миграция просто не выполнится, и
  // ошибка всплывёт позже — на первой записи лички или чтении ленты.
  it('ChatHistoryChannelSchema зарегистрирован в ChatModule', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ChatModule)).toContain(ChatHistoryChannelSchema);
  });
});
