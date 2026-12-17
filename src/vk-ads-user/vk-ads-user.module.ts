import { Module, OnModuleInit } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { SecretsService } from '../products/secrets.service';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdsUserController } from './vk-ads-user.controller';

/**
 * Кабинет VK Ads самого пользователя — отдельно от src/vk-ads (наша статистика).
 * SecretsService без состояния, поэтому берём свой экземпляр, а не тянем
 * ProductsModule со всем его составом. Миграция при старте: без таблицы
 * приложение не поднимается (образец — ContextResetModule).
 */
@Module({
  imports: [CommonModule],
  controllers: [VkAdsUserController],
  providers: [VkAdsAccountService, SecretsService],
  exports: [VkAdsAccountService],
})
export class VkAdsUserModule implements OnModuleInit {
  constructor(private readonly accounts: VkAdsAccountService) {}

  async onModuleInit(): Promise<void> {
    await this.accounts.migrate();
  }
}
