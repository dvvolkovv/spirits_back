import { Injectable, OnModuleInit } from '@nestjs/common';
import { AccountDeletionRegistry } from '../account-deletion/account-deletion.registry';
import {
  DeletionCancelledError,
  DeletionRetryError,
  deletionErrorKind,
} from '../account-deletion/account-deletion.safe';
import type {
  AccountDeletionAdapter,
  DeletionDiscovery,
  DeletionExecution,
  DeletionJobRow,
  DeletionPlan,
  DeletionResourceType,
} from '../account-deletion/account-deletion.types';
import { VkAdDraftService } from './vk-ad-draft.service';
import { VkAdsLaunchService } from './vk-ads-launch.service';

/**
 * Удаление аккаунта уносит рекламный кабинет, который человек подключил сам.
 * Личных данных тут три таблицы, а не две: ключи (vk_ads_accounts), цифры
 * (vk_user_ads_stats) и НАЗВАНИЯ его кампаний (vk_user_ads_meta) — последние
 * тоже принадлежат человеку и без этого шага не стёр бы их никто.
 *
 * Два шага, а не один:
 *  - vk-ads.stop (immediate) стирает только ключи. Между удалением и purge
 *    проходит срок хранения, а часовой тик берёт список из vk_ads_accounts и
 *    ходит в VK по чужим ключам — удалённого человека он не должен трогать ни часа;
 *  - vk-ads.purge (после retention) стирает все три таблицы. Ключи там повторно:
 *    stop мог не дойти, а повторный DELETE по пустому — тихий успех.
 *
 * Каждый DELETE несёт user_id и generation-предикат (как в support): если человек
 * между планированием и запуском снова стал активным, ничего не стирается.
 * Таблицу vk_ads_stats (контур Виртуального маркетолога, src/vk-ads) не трогаем:
 * в ней нет пользовательских строк.
 */

const GEN = `EXISTS (SELECT 1 FROM user_id u
     WHERE u.internal_id=$1 AND u.state='deleted' AND u.deletion_id=$2)`;

const STOP_SQL = `DELETE FROM vk_ads_accounts WHERE user_id = $1 AND ${GEN}`;

const PURGE_SQL: readonly string[] = [
  `DELETE FROM vk_ads_accounts WHERE user_id = $1 AND ${GEN}`,
  `DELETE FROM vk_user_ads_stats WHERE user_id = $1 AND ${GEN}`,
  `DELETE FROM vk_user_ads_meta WHERE user_id = $1 AND ${GEN}`,
  `DELETE FROM vk_ad_drafts WHERE user_id = $1 AND ${GEN}`,
];

export async function discoverVkAdsDeletion(ctx: DeletionDiscovery): Promise<DeletionPlan> {
  const { db, account } = ctx;
  // Единственный SQL discovery — generation gate; данные кабинета при планировании не читаются.
  const gen = await db.query(
    `SELECT 1 FROM user_id u
      WHERE u.internal_id = $1 AND u.state = 'deleted' AND u.deletion_id = $2`,
    [account.userId, account.deletionId],
  );
  if ((gen.rowCount ?? 0) === 0) return { jobs: [], skips: [] };
  return {
    jobs: [
      { resourceType: 'vk-ads.stop', resourceKey: 'vk-ads', phase: 'immediate', payload: {} },
      { resourceType: 'vk-ads.purge', resourceKey: 'vk-ads', phase: 'purge', payload: {} },
    ],
    skips: [],
  };
}

@Injectable()
export class VkAdsAccountDeletionAdapter implements OnModuleInit, AccountDeletionAdapter {
  readonly resourceTypes: readonly DeletionResourceType[] = ['vk-ads.stop', 'vk-ads.purge'];

  constructor(
    private readonly registry: AccountDeletionRegistry,
    private readonly drafts: VkAdDraftService,
    private readonly launcher: VkAdsLaunchService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async execute(job: DeletionJobRow, ctx: DeletionExecution): Promise<void> {
    if (job.resourceType !== 'vk-ads.stop' && job.resourceType !== 'vk-ads.purge') {
      throw new Error('unsupported_deletion_resource');
    }
    await ctx.assertCurrent(job);
    // Сначала останавливаем то, что крутится: после удаления ключей кампанию
    // не остановить и не увидеть, а тратить она продолжит. Сбой — повтор шага,
    // ключи при этом остаются на месте.
    if (job.resourceType === 'vk-ads.stop') {
      try {
        for (const d of await this.drafts.runningFor(job.userId)) {
          await this.launcher.stop(job.userId, d.id);
        }
      } catch (error: any) {
        if (error instanceof DeletionCancelledError) throw error;
        // Отозванный ключ — отказ навсегда, а не временный: повторять нечем.
        // Ровно так же поступает ручка отключения кабинета (контроллер).
        const reason = error?.name === 'VkAdsError' ? String(error.reason) : '';
        if (reason !== 'bad_key' && reason !== 'no_rights') {
          throw new DeletionRetryError(deletionErrorKind(error));
        }
      }
    }
    try {
      const sqls = job.resourceType === 'vk-ads.stop' ? [STOP_SQL] : PURGE_SQL;
      for (const sql of sqls) await ctx.db.query(sql, [job.userId, job.deletionId]);
    } catch (error) {
      if (error instanceof DeletionCancelledError) throw error;
      if (error instanceof DeletionRetryError) throw error;
      throw new DeletionRetryError(deletionErrorKind(error));
    }
  }
}
