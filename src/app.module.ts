import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { CommonModule } from './common/common.module';
import { PrivacyModule } from './privacy/privacy.module';
import { AccountDeletionModule } from './account-deletion/account-deletion.module';
import { AuthModule } from './auth/auth.module';
import { ProfileModule } from './profile/profile.module';
import { BackupModule } from './backup/backup.module';
import { AgentsModule } from './agents/agents.module';
import { CustomAgentsModule } from './custom-agents/custom-agents.module';
import { ProductsModule } from './products/products.module';
import { ChatModule } from './chat/chat.module';
import { TokensModule } from './tokens/tokens.module';
import { PaymentsModule } from './payments/payments.module';
import { ReferralModule } from './referral/referral.module';
import { AvatarModule } from './avatar/avatar.module';
import { Neo4jModule } from './neo4j/neo4j.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { MiscModule } from './misc/misc.module';
import { VideoModule } from './video/video.module';
import { AdminModule } from './admin/admin.module';
import { PeerModule } from './peer/peer.module';
import { SupportModule } from './support/support.module';
import { VkAdsUserModule } from './vk-ads-user/vk-ads-user.module';
import { ContactsModule } from './contacts/contacts.module';
import { McpModule } from './mcp/mcp.module';
import { TasksModule } from './tasks/tasks.module';
import { BusinessProfileModule } from './business-profile/business-profile.module';
import { IdentityModule } from './identity/identity.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { EventsModule } from './events/events.module';
import { BacklogModule } from './backlog/backlog.module';
import { BlogModule } from './blog/blog.module';
import { ShortsModule } from './shorts/shorts.module';
import { VpmModule } from './vpm/vpm.module';
import { InsightsModule } from './insights/insights.module';
import { VmmModule } from './vmm/vmm.module';
import { VkAdsModule } from './vk-ads/vk-ads.module';
import { OfferModule } from './offer/offer.module';
import { TgBotModule } from './tg-bot/tg-bot.module';
import { VoiceModule } from './voice/voice.module';
import { VoiceAvatarModule } from './voice-avatar/voice-avatar.module';
import { PushModule } from './push/push.module';
import { RoutineStoreModule } from './routine-push/routine-store.module';
import { RoutinePushModule } from './routine-push/routine-push.module';
import { AppOtaModule } from './app-ota/app-ota.module';
import { AppWidgetModule } from './app-widget/app-widget.module';
import { TripModule } from './trip/trip.module';
import { NotesModule } from './notes/notes.module';
import { AskModule } from './ask/ask.module';
import { CalendarModule } from './calendar/calendar.module';
import { TalerIdModule } from './talerid/talerid.module';
import { ZoomModule } from './zoom/zoom.module';
import { SpeechModule } from './speech/speech.module';
import { TmaModule } from './tma/tma.module';
import { VoiceCallModule } from './voice-call/voice-call.module';
import { MeetingModule } from './meeting/meeting.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { GuestTrialModule } from './guest-trial/guest-trial.module';
import { AlertBotModule } from './alert-bot/alert-bot.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    CommonModule,
    PrivacyModule,
    AccountDeletionModule,
    AuthModule,
    ProfileModule,
    BackupModule,
    AgentsModule,
    CustomAgentsModule,
    ProductsModule,
    ChatModule,
    TokensModule,
    PaymentsModule,
    ReferralModule,
    AvatarModule,
    Neo4jModule,
    SchedulerModule,
    MiscModule,
    VideoModule,
    AdminModule,
    PeerModule,
    SupportModule,
    VkAdsUserModule,
    ContactsModule,
    McpModule,
    TasksModule,
    BusinessProfileModule,
    IdentityModule,
    EventsModule,
    MonitoringModule,
    BacklogModule,
    BlogModule,
    ShortsModule,
    VpmModule,
    InsightsModule,
    VmmModule,
    VkAdsModule,
    OfferModule,
    TgBotModule,
    VoiceModule,
    VoiceAvatarModule,
    PushModule,
    RoutineStoreModule,
    RoutinePushModule,
    AppOtaModule,
    AppWidgetModule,
    TripModule,
    NotesModule,
    AskModule,
    CalendarModule,
    TalerIdModule,
    ZoomModule,
    SpeechModule,
    TmaModule,
    VoiceCallModule,
    MeetingModule,
    IntegrationsModule,
    GuestTrialModule,
    AlertBotModule,
  ],
})
export class AppModule {}
