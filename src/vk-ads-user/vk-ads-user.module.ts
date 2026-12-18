import { Module, OnModuleInit } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { SecretsService } from '../products/secrets.service';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';
import { VkAdDraftService } from './vk-ad-draft.service';
import { VkAdsLaunchService } from './vk-ads-launch.service';
import { AccountDeletionModule } from '../account-deletion/account-deletion.module';
import { VkAdsAccountDeletionAdapter } from './vk-ads-account-deletion.adapter';
import { VkAdsUserController } from './vk-ads-user.controller';

/**
 * Кабинет VK Ads самого пользователя — отдельно от src/vk-ads (наша статистика).
 * SecretsService без состояния, поэтому берём свой экземпляр, а не тянем
 * ProductsModule со всем его составом. Миграция при старте: без таблицы
 * приложение не поднимается (образец — ContextResetModule).
 */
@Module({
  imports: [CommonModule, AccountDeletionModule],
  controllers: [VkAdsUserController],
  providers: [VkAdsAccountService, SecretsService, VkAdsUserStatsService, VkAdDraftService, VkAdsLaunchService, VkAdsAccountDeletionAdapter],
  exports: [VkAdsAccountService, VkAdsUserStatsService, VkAdDraftService, VkAdsLaunchService],
})
export class VkAdsUserModule implements OnModuleInit {
  constructor(
    private readonly accounts: VkAdsAccountService,
    private readonly stats: VkAdsUserStatsService,
    private readonly drafts: VkAdDraftService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.accounts.migrate();
    await this.stats.migrate();
    await this.drafts.migrate();
  }
}
