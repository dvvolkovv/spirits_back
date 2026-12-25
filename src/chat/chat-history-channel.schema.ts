import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';

export const CHAT_HISTORY_CHANNEL_MIGRATION = '001_custom_chat_history_channel.sql';

/**
 * Колонка custom_chat_history.channel: NULL — веб, 'telegram' — личка
 * Telegram-бота, которая ведёт тот же разговор, что и веб-чат (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 1а).
 *
 * Миграция при старте, как у ContextResetModule: без колонки лента, запись
 * лички и сводки падали бы на SQL, поэтому сбой не глотается — приложение не
 * поднимается, pm2 перезапустит, и миграция повторится.
 */
@Injectable()
export class ChatHistoryChannelSchema implements OnModuleInit {
  private readonly logger = new Logger(ChatHistoryChannelSchema.name);

  constructor(private readonly pg: PgService) {}

  async onModuleInit(): Promise<void> {
    await this.migrate();
  }

  async migrate(): Promise<void> {
    // .sql в dist не копируется (nest-cli.json) — второй путь ведёт в src:
    // после сборки файл лежит в dist/chat, и «..» ровно два.
    const candidates = [
      path.join(__dirname, 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION),
      path.join(__dirname, '..', '..', 'src', 'chat', 'migrations', CHAT_HISTORY_CHANNEL_MIGRATION),
    ];
    const file = candidates.find((c) => fs.existsSync(c));
    if (!file) throw new Error(`chat migration ${CHAT_HISTORY_CHANNEL_MIGRATION} not found`);
    await this.pg.query(fs.readFileSync(file, 'utf8'));
    this.logger.log(`chat history channel migration applied from ${file}`);
  }
}
