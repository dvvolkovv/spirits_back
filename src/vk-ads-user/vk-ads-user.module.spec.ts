import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { CommonModule } from '../common/common.module';
import { PgService } from '../common/services/pg.service';
import { SecretsService } from '../products/secrets.service';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';
import { VkAdDraftService } from './vk-ad-draft.service';
import { VkAdsLaunchService } from './vk-ads-launch.service';
import { VkAdsUserController } from './vk-ads-user.controller';
import { VkAdsUserModule } from './vk-ads-user.module';

/**
 * Сборка модуля нестандартная: свой провайдер SecretsService и неявная опора
 * на глобальный ConfigModule. Спеки сервиса строят его руками и DI не видят.
 * Образец — context-reset.module.spec.ts.
 */
describe('VkAdsUserModule: состав и жизненный цикл', () => {
  it('объявляет сервис и SecretsService, экспортирует сервис, импортирует CommonModule', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, VkAdsUserModule)).toContain(CommonModule);
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, VkAdsUserModule);
    expect(providers).toContain(VkAdsAccountService);
    expect(providers).toContain(SecretsService);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, VkAdsUserModule)).toContain(VkAdsAccountService);
  });

  it('design:paramtypes сервиса — настоящие PgService и SecretsService (не Object)', () => {
    expect(Reflect.getMetadata('design:paramtypes', VkAdsAccountService)).toEqual([PgService, SecretsService]);
  });

  it('сервис статистики объявлен и получает настоящие PgService и VkAdsAccountService', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, VkAdsUserModule)).toContain(VkAdsUserStatsService);
    expect(Reflect.getMetadata('design:paramtypes', VkAdsUserStatsService)).toEqual([PgService, VkAdsAccountService, VkAdsLaunchService]);
  });

  it('сервис запуска объявлен и получает настоящие VkAdsAccountService и VkAdDraftService', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, VkAdsUserModule)).toContain(VkAdsLaunchService);
    expect(Reflect.getMetadata('design:paramtypes', VkAdsLaunchService)).toEqual([VkAdsAccountService, VkAdDraftService]);
  });

  it('контроллер получает все четыре зависимости настоящими типами', () => {
    expect(Reflect.getMetadata('design:paramtypes', VkAdsUserController)).toEqual([
      VkAdsAccountService,
      VkAdsUserStatsService,
      VkAdDraftService,
      VkAdsLaunchService,
    ]);
  });

  it('сервис черновиков объявлен и получает настоящий PgService', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, VkAdsUserModule)).toContain(VkAdDraftService);
    expect(Reflect.getMetadata('design:paramtypes', VkAdDraftService)).toEqual([PgService]);
  });

  it('onModuleInit применяет все миграции модуля', async () => {
    const accounts = { migrate: jest.fn(async () => {}) };
    const stats = { migrate: jest.fn(async () => {}) };
    const drafts = { migrate: jest.fn(async () => {}) };
    await new VkAdsUserModule(accounts as any, stats as any, drafts as any).onModuleInit();
    expect(accounts.migrate).toHaveBeenCalledTimes(1);
    expect(stats.migrate).toHaveBeenCalledTimes(1);
    expect(drafts.migrate).toHaveBeenCalledTimes(1);
  });

  it('сбой миграции прокидывается — приложение не стартует без таблицы', async () => {
    const accounts = { migrate: jest.fn(async () => { throw new Error('db down'); }) };
    const ok = { migrate: jest.fn() };
    await expect(new VkAdsUserModule(accounts as any, ok as any, ok as any).onModuleInit()).rejects.toThrow('db down');
  });
});
