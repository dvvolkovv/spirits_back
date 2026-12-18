import { DELETION_DEPENDENCIES, DELETION_DISCOVERERS } from '../account-deletion/account-deletion.catalog';
import { DELETION_RESOURCE_TYPES } from '../account-deletion/account-deletion.safe';
import type { DeletionJobRow } from '../account-deletion/account-deletion.types';
import { DeletionRetryError } from '../account-deletion/account-deletion.safe';
import { discoverVkAdsDeletion, VkAdsAccountDeletionAdapter } from './vk-ads-account-deletion.adapter';

/** Нечего останавливать: эти сценарии про SQL, а не про VK. */
const NO_DRAFTS = { runningFor: jest.fn(async () => []) } as any;
const NO_LAUNCHER = { stop: jest.fn() } as any;

const TABLES = ['vk_ads_accounts', 'vk_user_ads_stats', 'vk_user_ads_meta'];

function job(resourceType: string): DeletionJobRow {
  return { id: 'j', deletionId: 'd1', userId: 'u1', resourceType, resourceKey: 'vk-ads', phase: 'purge',
    payload: {}, status: 'running', attempts: 1, nextAttemptAt: new Date(), leaseUntil: null, lastErrorKind: null } as any;
}

function ctx(fail = false) {
  const queries: Array<{ sql: string; params: any[] }> = [];
  return {
    queries,
    assertCurrent: jest.fn(async () => undefined),
    db: { query: jest.fn(async (sql: string, params: any[] = []) => {
      if (fail) throw Object.assign(new Error('boom'), { code: '08006' });
      queries.push({ sql: sql.replace(/\s+/g, ' '), params });
      return { rows: [], rowCount: 0 };
    }) },
  } as any;
}

describe('vk-ads удаление аккаунта', () => {
  it('типы шагов зарегистрированы, discoverer в каталоге, purge ждёт stop', () => {
    expect(DELETION_RESOURCE_TYPES.has('vk-ads.stop' as any)).toBe(true);
    expect(DELETION_RESOURCE_TYPES.has('vk-ads.purge' as any)).toBe(true);
    expect(DELETION_DISCOVERERS).toContain(discoverVkAdsDeletion);
    expect(DELETION_DEPENDENCIES['vk-ads.purge' as any]).toEqual({ allOf: ['vk-ads.stop'] });
  });

  it('discover: два шага со статическим ключом, нужен текущий deletion', async () => {
    const db = { query: jest.fn(async () => ({ rows: [{}], rowCount: 1 })) };
    const plan = await discoverVkAdsDeletion({ db, account: { userId: 'u1', deletionId: 'd1' } } as any);
    expect(plan.jobs.map((j) => [j.resourceType, j.phase, j.resourceKey])).toEqual([
      ['vk-ads.stop', 'immediate', 'vk-ads'],
      ['vk-ads.purge', 'purge', 'vk-ads'],
    ]);
    const none = await discoverVkAdsDeletion({ db: { query: async () => ({ rows: [], rowCount: 0 }) }, account: { userId: 'u1', deletionId: 'd1' } } as any);
    expect(none.jobs).toEqual([]);
  });

  it('purge стирает все три таблицы, каждый DELETE — по user_id и поколению', async () => {
    const c = ctx();
    await new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, NO_DRAFTS, NO_LAUNCHER).execute(job('vk-ads.purge'), c);
    expect(c.assertCurrent).toHaveBeenCalled();
    for (const t of TABLES) {
      const q = c.queries.find((x: any) => x.sql.startsWith(`DELETE FROM ${t} `));
      expect(q).toBeDefined();
      expect(q.sql).toMatch(/user_id\s*=\s*\$1/);
      expect(q.sql).toMatch(/u\.deletion_id\s*=\s*\$2/);
      expect(q.params).toEqual(['u1', 'd1']);
    }
    expect(c.queries.some((x: any) => /vk_ads_stats\b/.test(x.sql))).toBe(false);
  });

  it('stop стирает только ключи — тик перестаёт ходить в VK по ним', async () => {
    const c = ctx();
    await new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, NO_DRAFTS, NO_LAUNCHER).execute(job('vk-ads.stop'), c);
    expect(c.queries).toHaveLength(1);
    expect(c.queries[0].sql).toMatch(/^DELETE FROM vk_ads_accounts WHERE user_id = \$1/);
  });

  it('сбой базы — повторяемая ошибка; чужой тип — отказ', async () => {
    const a = new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, NO_DRAFTS, NO_LAUNCHER);
    await expect(a.execute(job('vk-ads.purge'), ctx(true))).rejects.toBeInstanceOf(DeletionRetryError);
    await expect(a.execute(job('other.purge'), ctx())).rejects.toThrow('unsupported_deletion_resource');
  });

  it('onModuleInit регистрирует адаптер', () => {
    const registry = { register: jest.fn() };
    const a = new VkAdsAccountDeletionAdapter(registry as any, NO_DRAFTS, NO_LAUNCHER);
    a.onModuleInit();
    expect(registry.register).toHaveBeenCalledWith(a);
  });
});

// Удаление аккаунта обязано сначала ОСТАНОВИТЬ идущие кампании и только потом
// стереть ключи: без ключей мы ни остановить, ни даже увидеть кампанию не можем,
// а она продолжает тратить деньги человека (§5 спеки).
describe('vk-ads.stop: идущие кампании', () => {
  const job = { resourceType: 'vk-ads.stop', userId: 'u1', deletionId: 'del-1' } as any;
  const ctx = () => ({ assertCurrent: jest.fn(async () => undefined), db: { query: jest.fn(async () => ({ rowCount: 1 })) } }) as any;

  it('останавливает кампании перед удалением ключей', async () => {
    const order: string[] = [];
    const drafts = { runningFor: jest.fn(async () => [{ id: 'd1' }, { id: 'd2' }]) };
    const launcher = { stop: jest.fn(async () => { order.push('stop'); }) };
    const c = ctx();
    c.db.query = jest.fn(async () => { order.push('sql'); return { rowCount: 1 }; });
    const a = new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, drafts as any, launcher as any);

    await a.execute(job, c);

    expect(launcher.stop).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['stop', 'stop', 'sql']);
  });

  it('VK не ответил — шаг уходит на повтор, ключи остаются', async () => {
    const drafts = { runningFor: jest.fn(async () => [{ id: 'd1' }]) };
    const launcher = { stop: jest.fn(async () => { throw new Error('vk down'); }) };
    const c = ctx();
    const a = new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, drafts as any, launcher as any);

    await expect(a.execute(job, c)).rejects.toBeTruthy();

    expect(c.db.query).not.toHaveBeenCalled();
  });

  it('нечего останавливать — ключи стираются как раньше', async () => {
    const drafts = { runningFor: jest.fn(async () => []) };
    const launcher = { stop: jest.fn() };
    const c = ctx();
    const a = new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, drafts as any, launcher as any);

    await a.execute(job, c);

    expect(launcher.stop).not.toHaveBeenCalled();
    expect(c.db.query).toHaveBeenCalledTimes(1);
  });

  it('purge уносит и черновики кампаний', async () => {
    const c = ctx();
    const a = new VkAdsAccountDeletionAdapter({ register: jest.fn() } as any, { runningFor: jest.fn(async () => []) } as any, { stop: jest.fn() } as any);

    await a.execute({ ...job, resourceType: 'vk-ads.purge' }, c);

    const sqls = c.db.query.mock.calls.map((x: any[]) => x[0]).join(' ');
    expect(sqls).toContain('vk_ad_drafts');
    expect(sqls).toContain('vk_ads_accounts');
    expect(sqls).toContain('vk_user_ads_stats');
    expect(sqls).toContain('vk_user_ads_meta');
  });
});
