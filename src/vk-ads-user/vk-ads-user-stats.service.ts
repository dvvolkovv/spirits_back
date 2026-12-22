import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';
import { VkAdsAccountService, VkAdsCreds, VkAdsDecryptError, VkAdsFailureReason } from './vk-ads-account.service';
import { VkAdsClient, VkAdsError, toFailureReason } from './vk-ads.client';
import { VkAdsLaunchService } from './vk-ads-launch.service';

export type UserAdsBanner = { bannerId: number; name: string; state: string; shows: number; clicks: number; spent: number };
export type UserAdsCampaign = {
  planId: number; name: string; state: string; shows: number; clicks: number; spent: number;
  ctr: number | null; cpc: number | null; banners: UserAdsBanner[];
};
export type UserAdsDashboard = {
  campaigns: UserAdsCampaign[];
  /** Расход по объявлениям, чьей кампании нет в метаданных: итог обязан сходиться с суммой строк. */
  unassignedBanners: UserAdsBanner[];
  totals: { shows: number; clicks: number; spent: number };
  updatedAt: string | null;
};

// Ключ advisory-лока часового обхода: прод — кластер PM2 из двух процессов, @Cron сработает в обоих.
const HOURLY_LOCK_KEY = 1947433931;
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
    private readonly launch: VkAdsLaunchService,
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
    // Флаг ticking живёт в памяти одного процесса; от второго процесса защищает лок в базе.
    // Без него два обхода делили бы токен VK (deleteAllTokens одного гасит токен другого)
    // и переплетали prune с upsert.
    let lock: Awaited<ReturnType<PgService['tryAdvisoryLock']>> = null;
    try {
      lock = await this.pg.tryAdvisoryLock(HOURLY_LOCK_KEY);
      if (!lock) return; // обход уже идёт в другом процессе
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
      await lock?.release().catch(() => undefined);
    }
  }

  private async fetchAll(client: Pick<VkAdsClient, 'get'>, base: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const r: any = await client.get(`${base}&limit=${PAGE}&offset=${page * PAGE}`);
      // 200 с телом без items (страница шлюза, {"error":…}) — не «пустой кабинет», а сбой:
      // иначе пустой список дошёл бы до prune и стёр метаданные пользователя.
      if (!Array.isArray(r?.items)) throw new VkAdsError('unavailable', null);
      const items: any[] = r.items;
      out.push(...items);
      if (items.length < PAGE) break;
    }
    return out;
  }

  async refreshFor(userId: string): Promise<{ stored: number } | { error: VkAdsFailureReason }> {
    const today = new Date().toISOString().slice(0, 10);
    try {
      // credsFor внутри try: ошибка расшифровки (сменили ключ, битая коробка) — такой же отказ
      // по сохранённым ключам, он обязан попасть в отметку, а не вылететь исключением.
      const creds = await this.accounts.credsFor(userId);
      if (!creds) {
        // Отключился между списком и обходом. Память о прошлом сбое сбрасываем: ключ карты —
        // userId (у телефонных аккаунтов это номер), и устаревшая запись проглотила бы
        // первую строку журнала после повторного подключения.
        this.lastFailure.delete(userId);
        return { stored: 0 };
      }
      const client = this.makeClient(creds);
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
            ss.push(Number(b.shows) || 0); sc.push(Number(b.clicks) || 0); sm.push(this.spentOf(b.spent));
          }
        }
      }
      const kinds = [...plans.map(() => 'plan'), ...banners.map(() => 'banner')];
      const mids = [...plans.map((p) => Number(p.id)), ...ids];
      const mplan = [...plans.map(() => null), ...ids.map((id) => planOf.get(id) ?? null)];
      const mname = [...plans, ...banners].map((x) => String(x.name ?? ''));
      const mstate = [...plans.map((p) => planState(p, today)), ...banners.map(bannerState)];

      // Записи — только пока кабинет подключён (WHERE EXISTS): выгрузка, начатая до
      // отключения или удаления аккаунта, иначе вернула бы стёртые цифры и названия.
      await this.pg.query(
        `/* vk-user-stats:upsert-meta */
         INSERT INTO vk_user_ads_meta (user_id, kind, id, plan_id, name, state)
         SELECT $1, k, i, p, n, s FROM unnest($2::text[], $3::bigint[], $4::bigint[], $5::text[], $6::text[]) AS t(k, i, p, n, s)
          WHERE EXISTS (SELECT 1 FROM vk_ads_accounts WHERE user_id = $1)
         ON CONFLICT (user_id, kind, id) DO UPDATE
           SET plan_id = EXCLUDED.plan_id, name = EXCLUDED.name, state = EXCLUDED.state, updated_at = now()`,
        [userId, kinds, mids, mplan, mname, mstate],
      );
      if (sd.length) {
        await this.pg.query(
          `/* vk-user-stats:upsert-stats */
           INSERT INTO vk_user_ads_stats (user_id, date, banner_id, ad_plan_id, shows, clicks, spent, fetched_at)
           SELECT $1, d, b, p, s, c, m, now()
             FROM unnest($2::date[], $3::bigint[], $4::bigint[], $5::int[], $6::int[], $7::numeric[]) AS t(d, b, p, s, c, m)
            WHERE EXISTS (SELECT 1 FROM vk_ads_accounts WHERE user_id = $1)
           ON CONFLICT (user_id, date, banner_id) DO UPDATE
             SET ad_plan_id = EXCLUDED.ad_plan_id, shows = EXCLUDED.shows, clicks = EXCLUDED.clicks,
                 spent = EXCLUDED.spent, fetched_at = now()`,
          [userId, sd, sb, sp, ss, sc, sm],
        );
      }
      // Прореживание — последним и только по заведомо полному ответу: пустой/неполный
      // список (кампании пусты, а объявления нет) не должен стирать то, что мы уже знаем.
      // `NOT IN (пустое множество)` — TRUE для всех строк.
      if (plans.length > 0 && banners.length > 0) {
        await this.pg.query(
          `/* vk-user-stats:prune-meta */
           DELETE FROM vk_user_ads_meta
            WHERE user_id = $1
              AND (kind, id) NOT IN (SELECT k, i FROM unnest($2::text[], $3::bigint[]) AS t(k, i))`,
          [userId, kinds, mids],
        );
      }
      // Отметка — по ЭТОЙ строке и по сохранённым ключам: иначе мёртвый кабинет
      // навсегда остался бы «подключённым».
      await this.accounts.markChecked(userId, true, null);
      this.lastFailure.delete(userId);
      // Состояния кампаний сверяются ТЕМ ЖЕ клиентом и в том же проходе: второй
      // опрос упёрся бы в те же лимиты VK. Сбой сверки статистику не отменяет —
      // цифры уже сохранены, а состояния подтянутся следующим часом.
      try {
        await this.launch.syncStates(userId, client);
      } catch {
        this.log.warn('vk-ads-user: сверка состояний кампаний не удалась');
      }
      return { stored: sd.length };
    } catch (e: any) {
      // Клиент умеет и причины записи (нет денег, не тот макет): для статуса кабинета
      // они все значат «сейчас недоступно» — чинить человеку в них нечего.
      if (e instanceof VkAdsError) return this.failed(userId, toFailureReason(e.reason), e.status);
      // Ключи не расшифровываются (ротация общего ключа, порча): VK тут ни при чём, и
      // «попробуем снова автоматически» не поможет — только повторное подключение, то есть bad_key.
      if (e instanceof VkAdsDecryptError) return this.failed(userId, 'bad_key', null, 'сохранённые ключи не расшифровываются');
      // Ошибка базы или иная: текст не логируем, наружу — только «недоступно».
      return this.failed(userId, 'unavailable', null);
    }
  }

  /**
   * Расход из ответа VK — это деньги на экране: непустое значение, которое не
   * превратилось в число («1 234,56», «1,234.56»), нельзя молча записать нулём.
   * Пишем нулём по-прежнему (формат VK нам неизвестен точнее), но громко.
   */
  private spentOf(raw: unknown): string {
    if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return '0';
    const n = Number(raw);
    if (Number.isFinite(n)) return String(n);
    this.log.warn(`vk-ads-user: расход (spent) в неожиданном виде, записан как 0: «${String(raw).slice(0, 40)}»`);
    return '0';
  }

  private async failed(userId: string, reason: VkAdsFailureReason, status: number | null, note?: string) {
    await this.accounts.markChecked(userId, false, reason).catch(() => undefined);
    if (this.lastFailure.get(userId) !== reason) {
      this.lastFailure.set(userId, reason);
      // Без userId (у телефонных аккаунтов это номер) и без текста чужой ошибки.
      this.log.warn(`vk-ads-user: выгрузка не удалась — ${reason} (${note ?? `HTTP ${status ?? 'нет ответа'}`})`);
    }
    return { error: reason } as const;
  }

  /**
   * Новое состояние кампании после ДЕЙСТВИЯ САМОГО ЧЕЛОВЕКА — сразу, а не
   * часовым тиком. Иначе после «Остановить» кабинет ещё час показывал «Идёт
   * показ»: человек нажал кнопку, получил подтверждение — и видел обратное.
   *
   * Зовётся только когда VK уже подтвердил переход, поэтому это не обещание, а
   * запись того же, что записал бы тик. Объявления не трогаются: в VK мы гасим
   * и включаем план, а их состояние остаётся прежним.
   */
  async markOwnAction(userId: string, planId: number, state: 'paused' | 'active_idle'): Promise<void> {
    await this.pg.query(
      `/* vk-user-stats:mark-own-action */
       UPDATE vk_user_ads_meta SET state = $3, updated_at = now()
        WHERE user_id = $1 AND kind = 'plan' AND id = $2`,
      [userId, planId, state],
    );
  }

  async dashboardFor(userId: string, windowDays = 30): Promise<UserAdsDashboard> {
    // Все три запроса — под user_id = $1: это граница между пользователями. Плюс гейт «кабинет
    // подключён»: выгрузка, вставившая строки в миг отключения, оставила бы их без хозяина, а
    // сводка после отключения обязана быть пустой безусловно (WHERE EXISTS в upsert лишь сужает окно).
    const meta = await this.pg.query(
      `/* vk-user-stats:dash-meta */
       SELECT kind, id, plan_id, name, state FROM vk_user_ads_meta WHERE user_id = $1
         AND EXISTS (SELECT 1 FROM vk_ads_accounts WHERE user_id = $1)`,
      [userId],
    );
    const sums = await this.pg.query(
      `/* vk-user-stats:dash-sums */
       SELECT banner_id, SUM(shows)::int AS shows, SUM(clicks)::int AS clicks, SUM(spent)::numeric(12,2) AS spent
         FROM vk_user_ads_stats
        WHERE user_id = $1 AND date > current_date - $2::int
          AND EXISTS (SELECT 1 FROM vk_ads_accounts WHERE user_id = $1)
        GROUP BY banner_id`,
      [userId, Math.max(1, Math.floor(windowDays))],
    );
    const fetched = await this.pg.query(
      `/* vk-user-stats:dash-fetched */
       SELECT max(fetched_at) AS last FROM vk_user_ads_stats WHERE user_id = $1
         AND EXISTS (SELECT 1 FROM vk_ads_accounts WHERE user_id = $1)`,
      [userId],
    );

    const sumOf = new Map<number, { shows: number; clicks: number; cents: number }>();
    for (const r of sums.rows) {
      sumOf.set(Number(r.banner_id), { shows: Number(r.shows), clicks: Number(r.clicks), cents: cents(r.spent) });
    }
    const planIds = new Set<number>(meta.rows.filter((m: any) => m.kind === 'plan').map((m: any) => Number(m.id)));
    const bannersOf = new Map<number, UserAdsBanner[]>();
    const unassigned: UserAdsBanner[] = [];
    const seen = new Set<number>();
    for (const r of meta.rows.filter((m: any) => m.kind === 'banner')) {
      const s = sumOf.get(Number(r.id)) ?? { shows: 0, clicks: 0, cents: 0 };
      seen.add(Number(r.id));
      const b = { bannerId: Number(r.id), name: r.name, state: r.state, shows: s.shows, clicks: s.clicks, spent: s.cents / 100 };
      if (r.plan_id != null && planIds.has(Number(r.plan_id))) {
        const list = bannersOf.get(Number(r.plan_id)) ?? [];
        list.push(b);
        bannersOf.set(Number(r.plan_id), list);
      } else unassigned.push(b);
    }
    // Расход по объявлению, которого нет в метаданных вовсе, — тоже на виду, а не потерян.
    for (const [bid, s] of sumOf) {
      if (!seen.has(bid)) unassigned.push({ bannerId: bid, name: '', state: 'unknown', shows: s.shows, clicks: s.clicks, spent: s.cents / 100 });
    }
    unassigned.sort((a, b) => b.spent - a.spent || a.bannerId - b.bannerId);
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

    // Итоги — из сумм по базе, а не из campaigns: что бы ни выпало из группировки, деньги не теряются.
    let totalCents = 0, totalShows = 0, totalClicks = 0;
    for (const s of sumOf.values()) { totalCents += s.cents; totalShows += s.shows; totalClicks += s.clicks; }
    const last = fetched.rows[0]?.last;
    return {
      campaigns,
      unassignedBanners: unassigned,
      totals: { shows: totalShows, clicks: totalClicks, spent: totalCents / 100 },
      updatedAt: last ? new Date(last).toISOString() : null,
    };
  }
}
