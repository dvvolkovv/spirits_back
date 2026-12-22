import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { VkAdsAccountService } from './vk-ads-account.service';
import { VkAdDraftService, type AdDraft } from './vk-ad-draft.service';
import { VkAdsClient, VkAdsError } from './vk-ads.client';
import { isOwnImageUrl } from './vk-ad-creatives';

// sharp — CommonJS: default-импорт приезжает undefined. Тот же приём, что в
// chat-uploads/upload-thumb.ts и tg-bot.service.ts.
const sharp = require('sharp') as unknown as typeof import('sharp/lib/index');

/**
 * Пакет VK для цели «сайт», который МОЖНО создавать через API: у соседних по
 * каталогу стоит флаг no_create_campaigns, и они отвечают invalid_package.
 * Проверено живыми вызовами 17.12.2026 (§12 спеки).
 */
const SITE_PACKAGE_ID = 3232;
const SITE_OBJECTIVE = 'site_conversions';
const BIDDING = 'max_goals';

/**
 * Роли макетов и их точные размеры. VK выводит паттерн объявления сам — из
 * набора ролей; поле `patterns` в объявление не пишется (оно read-only).
 */
const SIZES: [role: string, w: number, h: number][] = [
  ['icon_256x256', 256, 256],
  ['image_1080x607', 1080, 607],
  ['image_607x1080', 607, 1080],
];

/**
 * Пауза между вызовами записи. Лимиты VK строгие и разные по ручкам: группы —
 * 5 в минуту, объявления — 4 в минуту (VK отдаёт их в теле 429). Сборка всегда
 * последовательная; без пауз половина объектов не создалась бы.
 */
const PAUSE_MS = 2000;

function reasonOf(e: unknown): string {
  return e instanceof VkAdsError ? e.reason : 'unavailable';
}

/**
 * Сборка кампании в VK и её запуск.
 *
 * Два правила держат деньги: всё создаётся со `status: 'blocked'`, а переход в
 * `active` — отдельный и последний вызов. Любой отказ до него оставляет
 * кампанию на паузе: она не тратит ничего.
 *
 * Сборка идемпотентна: идентификаторы объектов VK пишутся в черновик по мере
 * создания, и повторный запуск их не пересоздаёт.
 */
@Injectable()
export class VkAdsLaunchService {
  private readonly log = new Logger(VkAdsLaunchService.name);

  constructor(
    private readonly accounts: VkAdsAccountService,
    private readonly drafts: VkAdDraftService,
  ) {}

  /** Вынесено свойством, чтобы тест не ждал настоящие секунды. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Вынесено методом ради подмены в тестах: живой клиент ходит в VK. */
  protected async clientFor(userId: string): Promise<VkAdsClient> {
    const creds = await this.accounts.credsFor(userId);
    if (!creds) throw new VkAdsError('bad_key', null);
    return new VkAdsClient(creds);
  }

  /** Точный размер под роль VK: обрезаем по центру, а не растягиваем. */
  resize: (src: Buffer, w: number, h: number) => Promise<Buffer> = async (src, w, h) =>
    sharp(src).resize(w, h, { fit: 'cover' }).jpeg({ quality: 88 }).toBuffer();

  private async fetchImage(url: string): Promise<Buffer> {
    if (!isOwnImageUrl(url)) throw new VkAdsError('bad_creative', null);
    const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
    return Buffer.from(r.data as any);
  }

  /**
   * Три роли из макетов агента: иконка, горизонт и вертикаль. Размеры делаем
   * сами — иначе VK отвечает bad_width/bad_height, и человек видит отказ там,
   * где ошибся не он.
   */
  private async uploadCreatives(client: VkAdsClient, d: AdDraft): Promise<Record<string, { id: number }>> {
    const first = await this.fetchImage(d.creatives[0].url);
    const second = d.creatives[1] ? await this.fetchImage(d.creatives[1].url) : first;
    const content: Record<string, { id: number }> = {};
    for (const [role, w, h] of SIZES) {
      const src = role === 'image_607x1080' ? second : first;
      const bytes = await this.resize(src, w, h);
      const up = await client.upload(bytes, `${role}.jpg`);
      content[role] = { id: up.id };
      await this.sleep(PAUSE_MS);
    }
    return content;
  }

  /** Возраст списком, как у VK: от и до включительно. */
  private ageList(d: AdDraft): number[] | null {
    if (d.ageFrom === null || d.ageTo === null) return null;
    const from = Math.max(0, Math.min(d.ageFrom, d.ageTo));
    const to = Math.min(99, Math.max(d.ageFrom, d.ageTo));
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  }

  private targetings(d: AdDraft): Record<string, unknown> {
    const t: Record<string, unknown> = {};
    if (d.geoRegions.length) t.geo = { regions: d.geoRegions };
    const ages = this.ageList(d);
    if (ages) t.age = { age_list: ages, expand: false };
    if (d.sex === 'female' || d.sex === 'male') t.sex = [d.sex];
    return t;
  }

  private planBody(d: AdDraft, content: Record<string, { id: number }>, urlId: number): Record<string, unknown> {
    return {
      name: d.title || 'Кампания',
      objective: SITE_OBJECTIVE,
      status: 'blocked',
      // Потолок денег ставит сам VK. Дневного предела нет намеренно: VK не
      // принимает оба сразу («Can't set both budget_limit and budget_limit_day»),
      // а твёрдое обещание человеку — именно общая сумма.
      budget_limit: d.confirmedAmountRub,
      date_start: d.dateStart,
      date_end: d.dateEnd,
      autobidding_mode: BIDDING,
      campaigns: [
        {
          name: d.title || 'Группа',
          package_id: SITE_PACKAGE_ID,
          status: 'blocked',
          autobidding_mode: BIDDING,
          targetings: this.targetings(d),
          banners: [
            {
              name: d.title || 'Объявление',
              status: 'blocked',
              urls: { primary: { id: urlId } },
              content,
              textblocks: {
                title_40_vkads: { text: (d.headline || '').slice(0, 40) },
                text_90: { text: (d.body || '').slice(0, 90) },
                cta_sites_full: { text: d.cta || 'learnMore' },
              },
            },
          ],
        },
      ],
    };
  }

  /** Состояния, из которых остановка осмысленна: кампания уже дошла до VK или идёт к нему. */
  private static readonly STOPPABLE = ['launching', 'running', 'stopping', 'failed', 'rejected'];

  private async createInVk(client: VkAdsClient, d: AdDraft): Promise<{ planId: number; groupId: number; bannerId?: number }> {
    const content = await this.uploadCreatives(client, d);
    const urlId = await client.registerUrl(d.targetUrl as string);
    await this.sleep(PAUSE_MS);
    const res: any = await client.post('/ad_plans.json', this.planBody(d, content, urlId));
    const planId = Number(res?.id);
    const groupId = Number(res?.campaigns?.[0]?.id);
    await this.sleep(PAUSE_MS);
    // Идентификатор объявления вложенный ответ не возвращает — читаем обратно.
    let bannerId: number | undefined;
    try {
      const b: any = await client.get(`/banners.json?_campaign_id__in=${groupId}&fields=id`);
      const id = b?.items?.[0]?.id;
      if (id) bannerId = Number(id);
    } catch {
      // Не нашли — не беда: кампания уже создана, объявление подтянет часовая сверка.
      bannerId = undefined;
    }
    return { planId, groupId, bannerId };
  }

  /**
   * Запуск подтверждённого черновика. Вызывается ТОЛЬКО из ручки кабинета,
   * после атомарного `confirm`: у модели такого инструмента нет.
   *
   * Возвращает номер плана в VK — им кабинет отмечает новое состояние кампании
   * в сводке сразу, не дожидаясь часового тика. `null` значит «отмечать нечего».
   */
  async launch(d: AdDraft): Promise<number | null> {
    // Потолок денег берётся ТОЛЬКО из подтверждённого. Пустое поле значит, что
    // запуск пришёл мимо подтверждения, — такой путь обязан падать, а не
    // подставлять сумму из черновика, которую человек мог и не видеть.
    if (!d.confirmedAmountRub || d.confirmedAmountRub <= 0) {
      await this.drafts.setState(d.id, 'failed', 'bad_draft');
      throw new VkAdsError('bad_draft', null);
    }
    const client = await this.clientFor(d.userId);
    let planId = d.vkPlanId;
    try {
      if (!planId) {
        const made = await this.createInVk(client, d);
        planId = made.planId;
        await this.drafts.setVkIds(d.id, made);
      }

      // Пока шла сборка (десятки секунд), человек мог нажать «Остановить» в
      // другой вкладке. Перечитываем состояние ПЕРЕД единственным платным
      // вызовом: иначе остановка отвечает «остановлено», а кампания уходит в
      // работу — прямое нарушение анти-цели спеки.
      const now = await this.drafts.get(d.userId, d.id);
      if (!now || now.state !== 'launching') {
        this.log.warn('vk-ads: запуск отменён — черновик больше не в состоянии launching');
        await this.drafts.setState(d.id, 'stopped');
        return null;
      }

      // Включаем снизу вверх: объявление и группа сами по себе не крутятся,
      // пока план на паузе. Деньги начинает тратить только последний вызов.
      const made = now;
      if (made.vkBannerId) await this.setActiveQuietly(client, `/banners/${made.vkBannerId}.json`);
      if (made.vkGroupId) await this.setActiveQuietly(client, `/campaigns/${made.vkGroupId}.json`);
      await client.setStatus(`/ad_plans/${planId}.json`, 'active');
      await this.drafts.setState(d.id, 'running');
      return planId;
    } catch (e) {
      const reason = reasonOf(e);
      // Кампания могла остаться включённой: гасим её обратно, и только если это
      // удалось — говорим «не запустилась». Иначе состояние остаётся живым
      // (stopping), чтобы её видели и часовая сверка, и кнопка «Остановить».
      let blocked = true;
      if (planId) {
        try {
          await client.setStatus(`/ad_plans/${planId}.json`, 'blocked');
        } catch {
          blocked = false;
        }
      }
      await this.drafts.setState(d.id, blocked ? 'failed' : 'stopping', reason);
      this.log.warn(`vk-ads: кампания не запустилась — ${reason}${blocked ? '' : ', погасить не удалось'}`);
      throw e;
    }
  }

  /**
   * Включение объявления или группы. Отказ здесь не фатален: при выключенном
   * плане ни то, ни другое не крутится, а часовая сверка покажет настоящее
   * состояние. Падать тут значило бы ронять запуск из-за мелочи.
   */
  private async setActiveQuietly(client: VkAdsClient, path: string): Promise<void> {
    try {
      await client.setStatus(path, 'active');
      await this.sleep(PAUSE_MS);
    } catch (e) {
      this.log.warn(`vk-ads: не удалось включить ${path.split('/')[1]} — ${reasonOf(e)}`);
    }
  }

  /**
   * Остановка. «Остановлено» говорится только после ответа VK.
   *
   * Возвращает номер остановленного плана — тем же способом, что и `launch`:
   * кабинет меняет строку сводки сразу после ответа VK.
   */
  async stop(userId: string, draftId: string): Promise<number | null> {
    const d = await this.drafts.get(userId, draftId);
    if (!d) throw new NotFoundException('Кампания не найдена');
    // Черновик, который никогда не запускали, останавливать нечего: иначе он
    // уедет в stopped, перестанет правиться агентом и повиснет мёртвым.
    if (!VkAdsLaunchService.STOPPABLE.includes(d.state)) {
      throw new ConflictException('Эту кампанию нечего останавливать: она ещё не запускалась');
    }
    if (!d.vkPlanId) {
      await this.drafts.setState(d.id, 'stopped');
      return null;
    }
    await this.drafts.setState(d.id, 'stopping');
    const client = await this.clientFor(userId);
    await client.setStatus(`/ad_plans/${d.vkPlanId}.json`, 'blocked');
    await this.drafts.setState(d.id, 'stopped');
    return d.vkPlanId;
  }

  /**
   * Сверка состояний с VK: кампанию могли остановить в самом кабинете VK, а
   * объявление — забраковать на модерации. Зовётся из часового тика статистики,
   * своего опроса не заводит: лимиты обращений общие на кабинет.
   */
  async syncStates(userId: string, client: Pick<VkAdsClient, 'get'>): Promise<void> {
    const live = await this.drafts.liveWithVkIds(userId);
    if (!live.length) return;
    let plans: any[] = [];
    let banners: any[] = [];
    try {
      const planIds = live.map((d) => d.vkPlanId).filter(Boolean).join(',');
      const pr: any = await client.get(`/ad_plans.json?_id__in=${planIds}&fields=id,status,delivery`);
      plans = pr?.items ?? [];
      const bannerIds = live.map((d) => d.vkBannerId).filter(Boolean);
      if (bannerIds.length) {
        const br: any = await client.get(`/banners.json?_id__in=${bannerIds.join(',')}&fields=id,moderation_status`);
        banners = br?.items ?? [];
      }
    } catch (e) {
      // VK не ответил — состояния не трогаем вовсе: молчание не означает остановку.
      this.log.warn(`vk-ads: сверка состояний не удалась — ${reasonOf(e)}`);
      return;
    }

    for (const d of live) {
      // Кампания прямо сейчас собирается: план в VK ещё на паузе по построению,
      // и «остановлено» здесь было бы ложью на несколько секунд.
      if (d.state === 'launching') continue;
      const plan = plans.find((p) => Number(p.id) === d.vkPlanId);
      const banner = banners.find((b) => Number(b.id) === d.vkBannerId);
      if (banner?.moderation_status === 'banned') {
        if (d.state !== 'rejected') await this.drafts.setState(d.id, 'rejected', 'moderation');
        continue;
      }
      if (!plan) continue;
      if (plan.status === 'blocked' && d.state !== 'stopped') {
        await this.drafts.setState(d.id, 'stopped');
      } else if (plan.status === 'active' && d.state !== 'running') {
        await this.drafts.setState(d.id, 'running');
      }
    }
  }
}
