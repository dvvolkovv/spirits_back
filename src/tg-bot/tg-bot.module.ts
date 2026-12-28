import { Module, forwardRef } from '@nestjs/common';
import { AccountDeletionModule } from '../account-deletion/account-deletion.module';
import { TgAccountDeletionAdapter } from './tg-account-deletion.adapter';
import { TgBotController } from './tg-bot.controller';
import { TgBotConfigController } from './tg-bot-config.controller';
import { TgBotService } from './tg-bot.service';
import { TgGrammyClient } from './tg-grammy.client';
import { TgIdentityService } from './tg-identity.service';
import { TgConfigService } from './tg-config.service';
import { TgClaimService } from './tg-claim.service';
import { TgRouterService } from './tg-router.service';
import { TgVoiceService } from './tg-voice.service';
import { TgBillingService } from './tg-billing.service';
import { TgCommandsService } from './tg-commands.service';
import { TgMeetingService } from './tg-meeting.service';
import { TgVideoDispatchService } from './tg-video-dispatch.service';
import { AgentsModule } from '../agents/agents.module';
import { CommonModule } from '../common/common.module';
import { MiscModule } from '../misc/misc.module';
import { VideoModule } from '../video/video.module';
import { MeetingModule } from '../meeting/meeting.module';
import { RoomModule } from '../meeting/room.module';
import { BlogModule } from '../blog/blog.module';
import { InsightsModule } from '../insights/insights.module';
import { ShortsModule } from '../shorts/shorts.module';
import { CostGrowthService } from '../cost-growth/cost-growth.service';
import { ProductsModule } from '../products/products.module';
import { TgProductActionsService } from './tg-product-actions.service';
import { ChatModule } from '../chat/chat.module';
import { CalendarModule } from '../calendar/calendar.module';
import { PushModule } from '../push/push.module';
import { TgRelaySettings } from './tg-relay-settings';
import { TgRelayTurnService } from './tg-relay-turn.service';
import { TgCalendarCardsService } from './tg-calendar-cards.service';
import { ReminderDispatchService } from './reminder-dispatch.service';

@Module({
  // forwardRef на BlogModule и ShortsModule — вторая половина разрыва колец:
  // блог и ролики берут отсюда TgGrammyClient, бот оттуда — сервисы кнопок.
  imports: [
    AccountDeletionModule,
    AgentsModule,
    CommonModule,
    MiscModule,
    VideoModule,
    MeetingModule,
    RoomModule,
    forwardRef(() => BlogModule),
    forwardRef(() => ShortsModule),
    // Кнопки сводки «Затыки недели»: модуль сводки шлёт через TgGrammyClient,
    // а бот зовёт его обработчик — кольцо рвётся forwardRef с обеих сторон.
    forwardRef(() => InsightsModule),
    // Карточки продуктов (удаление, ключи бота): ProductActionsService и
    // ProductLifecycleService — конструкторские зависимости
    // TgProductActionsService. Кольца нет: products ничего не импортирует
    // отсюда — forwardRef не нужен.
    ProductsModule,
    // Ход через релей (спека 2026-12-25-tg-bot-via-relay): ChatService —
    // runChannelTurn, buildUploadHandoff, лента. Кольца нет: chat ничего не
    // импортирует отсюда.
    ChatModule,
    // Карточки событий и напоминания в личке. Кольца нет: calendar ничего не
    // импортирует отсюда.
    CalendarModule,
    PushModule,
  ],
  controllers: [TgBotController, TgBotConfigController],
  providers: [
    TgBotService, TgGrammyClient, TgIdentityService, TgConfigService,
    TgClaimService, TgRouterService, TgVoiceService, TgBillingService, TgCommandsService,
    TgVideoDispatchService, TgMeetingService, CostGrowthService, TgProductActionsService,
    TgAccountDeletionAdapter,
    TgRelaySettings, TgRelayTurnService, TgCalendarCardsService, ReminderDispatchService,
  ],
  exports: [
    TgBotService, TgGrammyClient, TgIdentityService, TgConfigService,
    TgClaimService, TgRouterService, TgVoiceService, TgBillingService, TgCommandsService,
  ],
})
export class TgBotModule {}
