import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { ChatToolsService } from './chat-tools';
import { MiscModule } from '../misc/misc.module';
import { RoomModule } from '../meeting/room.module';
import { CommonModule } from '../common/common.module';
import { VideoModule } from '../video/video.module';
import { CalendarModule } from '../calendar/calendar.module';
import { TalerIdModule } from '../talerid/talerid.module';
import { SpeechModule } from '../speech/speech.module';
import { TokensModule } from '../tokens/tokens.module';
import { ChatFileStore } from './chat-files/chat-file-store';
import { ChatFilesController } from './chat-files/chat-files.controller';
import { ChatFilesService } from './chat-files/chat-files.service';
import { ChatThumbController } from './chat-files/chat-thumb.controller';
import { ThumbnailService } from './chat-files/thumbnail.service';
import { HumanDesignModule } from '../human-design/human-design.module';
import { CostGrowthService } from '../cost-growth/cost-growth.service';
import { ProductsModule } from '../products/products.module';
import { ActionPlansController } from './action-plans/action-plans.controller';
import { ActionPlansService } from './action-plans/action-plans.service';
import { AccountDeletionModule } from '../account-deletion/account-deletion.module';
import { ChatFileAccountDeletionAdapter } from './chat-files/chat-file-account-deletion.adapter';
import { ChatUploadsModule } from './chat-uploads/chat-uploads.module';
import { ContextResetModule } from './context-reset/context-reset.module';
import { VkAdsUserModule } from '../vk-ads-user/vk-ads-user.module';
import { ChatHistoryChannelSchema } from './chat-history-channel.schema';

@Module({
  imports: [MiscModule, CommonModule, RoomModule, VideoModule, CalendarModule, TalerIdModule, SpeechModule, TokensModule, HumanDesignModule, ProductsModule, AccountDeletionModule, ChatUploadsModule, ContextResetModule, VkAdsUserModule],
  controllers: [ChatController, ChatFilesController, ChatThumbController, ActionPlansController],
  providers: [ChatService, ChatToolsService, ChatFileStore, ChatFilesService, ThumbnailService, CostGrowthService, ActionPlansService, ChatFileAccountDeletionAdapter, ChatHistoryChannelSchema],
  // ContextResetModule реэкспортируется: точку «Чистого листа» читают и модули,
  // импортирующие ChatModule (голосовой звонок, VoiceCallModule).
  exports: [ChatToolsService, ChatService, ChatFilesService, ContextResetModule],
})
export class ChatModule {}
