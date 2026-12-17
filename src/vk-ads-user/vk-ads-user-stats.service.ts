import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';
import { VkAdsAccountService, VkAdsCreds, VkAdsFailureReason } from './vk-ads-account.service';
import { VkAdsClient, VkAdsError } from './vk-ads.client';

export type UserAdsBanner = { bannerId: number; name: string; state: string; shows: number; clicks: number; spent: number };
export type UserAdsCampaign = {
  planId: number; name: string; state: string; shows: number; clicks: number; spent: number;
  ctr: number | null; cpc: number | null; banners: UserAdsBanner[];
};
export type UserAdsDashboard = {
  campaigns: UserAdsCampaign[];
  totals: { shows: number; clicks: number; spent: number };
  updatedAt: string | null;
};

const PAGE = 100;
const MAX_PAGES = 10;
// Статистику берём за несколько последних дней, а не за «сегодня»: VK досчитывает
// вчерашние цифры задним числом, а upsert по (user_id, date, banner_id) их поправит.
const FETCH_DAYS = 3;
const STAT_CHUNK = 100; // id объявлений в одном запросе: иначе URL упрётся в лимит длины

// Правила состояний — те же, что planState/bannerState в src/vk-ads/vk-ads.service.ts
// (там контур Виртуального маркетолога; копия, а не импорт, чтобы его не трогать).
// status === 'blocked' у VK означает «на паузе».
function planState(p: any, today: string): string {
  if (p.date_end && today > p.date_end) return 'finished';
  if (p.status === 'blocked') return 'paused';
  if (p.delivery === 'delivering') return 'delivering';
  return 'active_idle';
}
function bannerState(b: any): string {
  const m = b.moderation_status;
  if (m === 'pending') return 'moderation';
  if (m === 'banned' || m === 'rejected' || m === 'declined') return 'rejected';
  if (b.status === 'blocked') return 'paused';
  if (b.delivery === 'delivering') return 'delivering';
  return 'idle';
}

const cents = (v: unknown): number => Math.round(Number(v) * 100) || 0;

/**
 * Почасовая выгрузка статистики кабинетов, которые подключили пользователи, и
 * сводка для экрана. Всё лежит под user_id: чужого здесь не бывает по построению,
 * и каждый запрос чтения несёт `user_id = $1`.
 */
@Injectable()
export class VkAdsUserStatsService {
  private log = new Logger(VkAdsUserStatsService.name);
  // Последняя причина сбоя по пользователю: повторный сбой с той же причиной не
  // пишем в журнал (VK лежит часами — иначе строка на каждый тик на каждого).
  private lastFailure = new Map<string, VkAdsFailureReason>();
  private ticking = false;

  constructor(
    private readonly pg: PgService,
    private readonly accounts: VkAdsAccountService,
  ) {}

  /** Шов для тестов: в проде всегда настоящий клиент. */
  protected makeClient(creds: VkAdsCreds): Pick<VkAdsClient, 'get'> {
    return new VkAdsClient(creds);
  }

  async migrate(): Promise<void> {
    const name = '002_vk_user_ads_stats.sql';
    const candidates = [
      path.join(__dirname, 'migrations', name),
      path.join(__dirname, '..', '..', 'src', 'vk-ads-user', 'migrations', name),
    ];
    const p = candidates.find((c) => fs.existsSync(c));
    if (!p) throw new Error('vk-user-ads-stats migration 002 not found');
    await this.pg.query(fs.readFileSync(p, 'utf8'));
  }

  @Cron('0 7 * * * *')
  async hourly(): Promise<void> {
    if (this.ticking) return; // прошлый обход ещё идёт — не накладываемся
    this.ticking = true;
    try {
      const ids = await this.accounts.connectedUserIds();
      // По одному: общий лимит VK и общий пул соединений; сбой одного не касается остальных.
      for (const id of ids) {
        try {
          await this.refreshFor(id);
        } catch {
          // Текст ошибки не пишем: в нём может оказаться что угодно от расшифровки ключей.
          this.log.warn('vk-ads-user: обход пользователя прерван непредвиденной ошибкой');
        }
      }
    } catch {
      this.log.warn('vk-ads-user: не удалось получить список подключённых');
    } finally {
      this.ticking = false;
    }
  }

  private async fetchAll(client: Pick<VkAdsClient, 'get'>, base: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const r: any = await client.get(`${base}&limit=${PAGE}&offset=${page * PAGE}`);
      const items: any[] = r?.items ?? [];
      out.push(...items);
      if (items.length < PAGE) break;
    }
    return out;
  }

  async refreshFor(userId: string): Promise<{ stored: number } | { error: VkAdsFailureReason }> {
    const creds = await this.accounts.credsFor(userId);
    if (!creds) return { stored: 0 }; // отключился между списком и обходом
    const client = this.makeClient(creds);
    const today = new Date().toISOString().slice(0, 10);
    try {
      // Сначала всё читаем у VK и только потом пишем: сбой на полпути не оставит
      // половину новых цифр и не сотрёт прежние.
      const plans = await this.fetchAll(client, '/ad_plans.json?fields=id,name,status,delivery,date_end');
      const banners = await this.fetchAll(client, '/banners.json?fields=id,name,ad_plan_id,status,moderation_status,delivery');
      const ids = banners.map((b) => Number(b.id));
      const from = new Date(Date.now() - FETCH_DAYS * 86400_000).toISOString().slice(0, 10);
      const planOf = new Map<number, number | null>(banners.map((b) => [Number(b.id), b.ad_plan_id != null ? Number(b.ad_plan_id) : null]));
      const sd: string[] = [], sb: number[] = [], sp: (number | null)[] = [], ss: number[] = [], sc: number[] = [], sm: string[] = [];
      for (let i = 0; i < ids.length; i += STAT_CHUNK) {
        const chunk = ids.slice(i, i + STAT_CHUNK).join(',');
        const r: any = await client.get(`/statistics/banners/day.json?id=${chunk}&date_from=${from}&date_to=${today}`);
        for (const it of r?.items ?? []) {
          const bid = Number(it.id);
          for (const row of it.rows ?? []) {
            const b = row.base || row;
            sd.push(row.date); sb.push(bid); sp.push(planOf.get(bid) ?? null);
            ss.push(Number(b.shows) || 0); sc.push(Number(b.clicks) || 0); sm.push(String(Number(b.spent) || 0));
          }
        }
      }
      const kinds = [...plans.map(() => 'plan'), ...banners.map(() => 'banner')];
      const mids = [...plans.map((p) => Number(p.id)), ...ids];
      const mplan = [...plans.map(() => null), ...ids.map((id) => planOf.get(id) ?? null)];
      const mname = [...plans, ...banners].map((x) => String(x.name ?? ''));
      const mstate = [...plans.map((p) => planState(p, today)), ...banners.map(bannerState)];

      await this.pg.query(
        `/* vk-user-stats:upsert-meta */
         INSERT INTO vk_user_ads_meta (user_id, kind, id, plan_id, name, state)
         SELECT $1, k, i, p, n, s FROM unnest($2::text[], $3::bigint[], $4::bigint[], $5::text[], $6::text[]) AS t(k, i, p, n, s)
         ON CONFLICT (user_id, kind, id) DO UPDATE
           SET plan_id = EXCLUDED.plan_id, name = EXCLUDED.name, state = EXCLUDED.state, updated_at = now()`,
        [userId, kinds, mids, mplan, mname, mstate],
      );
      await this.pg.query(
        `/* vk-user-stats:prune-meta */
         DELETE FROM vk_user_ads_meta
          WHERE user_id = $1
            AND (kind, id) NOT IN (SELECT k, i FROM unnest($2::text[], $3::bigint[]) AS t(k, i))`,
        [userId, kinds, mids],
      );
      if (sd.length) {
        await this.pg.query(
          `/* vk-user-stats:upsert-stats */
           INSERT INTO vk_user_ads_stats (user_id, date, banner_id, ad_plan_id, shows, clicks, spent, fetched_at)
           SELECT $1, d, b, p, s, c, m, now()
             FROM unnest($2::date[], $3::bigint[], $4::bigint[], $5::int[], $6::int[], $7::numeric[]) AS t(d, b, p, s, c, m)
           ON CONFLICT (user_id, date, banner_id) DO UPDATE
             SET ad_plan_id = EXCLUDED.ad_plan_id, shows = EXCLUDED.shows, clicks = EXCLUDED.clicks,
                 spent = EXCLUDED.spent, fetched_at = now()`,
          [userId, sd, sb, sp, ss, sc, sm],
        );
      }
      // Отметка — по ЭТОЙ строке и по сохранённым ключам: иначе мёртвый кабинет
      // навсегда остался бы «подключённым».
      await this.accounts.markChecked(userId, true, null);
      this.lastFailure.delete(userId);
      return { stored: sd.length };
    } catch (e: any) {
      if (e instanceof VkAdsError) return this.failed(userId, e.reason, e.status);
      // Ошибка базы или иная: текст не логируем, наружу — только «недоступно».
      return this.failed(userId, 'unavailable', null);
    }
  }

  private async failed(userId: string, reason: VkAdsFailureReason, status: number | null) {
    await this.accounts.markChecked(userId, false, reason).catch(() => undefined);
    if (this.lastFailure.get(userId) !== reason) {
      this.lastFailure.set(userId, reason);
      // Без userId (у телефонных аккаунтов это номер) и без текста чужой ошибки.
      this.log.warn(`vk-ads-user: выгрузка не удалась — ${reason} (HTTP ${status ?? 'нет ответа'})`);
    }
    return { error: reason } as const;
  }

  async dashboardFor(userId: string, windowDays = 30): Promise<UserAdsDashboard> {
    // Все три запроса — под user_id = $1: это граница между пользователями.
    const meta = await this.pg.query(
      `/* vk-user-stats:dash-meta */
       SELECT kind, id, plan_id, name, state FROM vk_user_ads_meta WHERE user_id = $1`,
      [userId],
    );
    const sums = await this.pg.query(
      `/* vk-user-stats:dash-sums */
       SELECT banner_id, SUM(shows)::int AS shows, SUM(clicks)::int AS clicks, SUM(spent)::numeric(12,2) AS spent
         FROM vk_user_ads_stats
        WHERE user_id = $1 AND date > current_date - $2::int
        GROUP BY banner_id`,
      [userId, Math.max(1, Math.floor(windowDays))],
    );
    const fetched = await this.pg.query(
      `/* vk-user-stats:dash-fetched */
       SELECT max(fetched_at) AS last FROM vk_user_ads_stats WHERE user_id = $1`,
      [userId],
    );

    const sumOf = new Map<number, { shows: number; clicks: number; cents: number }>();
    for (const r of sums.rows) {
      sumOf.set(Number(r.banner_id), { shows: Number(r.shows), clicks: Number(r.clicks), cents: cents(r.spent) });
    }
    const bannersOf = new Map<number, UserAdsBanner[]>();
    for (const r of meta.rows.filter((m: any) => m.kind === 'banner')) {
      const s = sumOf.get(Number(r.id)) ?? { shows: 0, clicks: 0, cents: 0 };
      const list = bannersOf.get(Number(r.plan_id)) ?? [];
      list.push({ bannerId: Number(r.id), name: r.name, state: r.state, shows: s.shows, clicks: s.clicks, spent: s.cents / 100 });
      bannersOf.set(Number(r.plan_id), list);
    }
    const campaigns: UserAdsCampaign[] = meta.rows.filter((m: any) => m.kind === 'plan').map((p: any) => {
      const banners = bannersOf.get(Number(p.id)) ?? [];
      const shows = banners.reduce((a, b) => a + b.shows, 0);
      const clicks = banners.reduce((a, b) => a + b.clicks, 0);
      const c = banners.reduce((a, b) => a + cents(b.spent), 0);
      return {
        planId: Number(p.id), name: p.name, state: p.state, shows, clicks, spent: c / 100,
        ctr: shows > 0 ? Math.round((10000 * clicks) / shows) / 100 : null,
        cpc: clicks > 0 ? Math.round(c / clicks) / 100 : null,
        banners: banners.sort((a, b) => b.spent - a.spent || a.bannerId - b.bannerId),
      };
    }).sort((a, b) => b.spent - a.spent || a.planId - b.planId);

    const totalCents = campaigns.reduce((a, c) => a + cents(c.spent), 0);
    const last = fetched.rows[0]?.last;
    return {
      campaigns,
      totals: {
        shows: campaigns.reduce((a, c) => a + c.shows, 0),
        clicks: campaigns.reduce((a, c) => a + c.clicks, 0),
        spent: totalCents / 100,
      },
      updatedAt: last ? new Date(last).toISOString() : null,
    };
  }
}
