import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtGuard } from '../common/guards/jwt.guard';
import { VkAdsAccountService, VkAdsFailureReason } from './vk-ads-account.service';
import { VkAdsClient } from './vk-ads.client';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';
import { VkAdDraftConflictError, VkAdDraftService, type AdDraft } from './vk-ad-draft.service';
import { VkAdsLaunchService } from './vk-ads-launch.service';

/** Тексты человеку — по коду причины; свободный текст VK наружу не идёт никогда. */
const MESSAGES: Record<VkAdsFailureReason, string> = {
  bad_key: 'VK не принял этот ключ. Проверьте, что скопировали client_id и client_secret целиком и из того же приложения.',
  no_rights: 'Ключ принят, но у него нет доступа к статистике кабинета. Проверьте права приложения в кабинете VK.',
  unavailable: 'VK сейчас не отвечает. Попробуйте ещё раз через несколько минут.',
};

/**
 * Отказ VK человеческой фразой. Код наружу не отдаём: «no_money» человеку не
 * говорит ничего, а текст самого VK может нести тело запроса с ключами.
 */
const LAUNCH_MESSAGES: Record<string, string> = {
  no_money: 'На рекламном счёте VK не хватает денег. Пополните баланс кабинета VK и запустите снова.',
  bad_creative: 'VK не принял макет. Попросите ассистента сделать картинку заново.',
  bad_draft: 'VK не принял кампанию: что-то в ней его не устроило. Попросите ассистента пересобрать черновик.',
  rate_limited: 'VK сейчас отвечает слишком часто отказом по частоте обращений. Попробуйте через минуту.',
  bad_key: 'VK не принял ключ кабинета. Подключите кабинет заново.',
  no_rights: 'У ключа нет права создавать кампании. Проверьте права приложения в кабинете VK.',
  unavailable: 'VK сейчас не отвечает. Попробуйте ещё раз через несколько минут.',
};

/** Кривой id не должен доходить до колонки uuid: Postgres ответит 22P02, а человек — 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Состояния, из которых черновик можно удалить: идущую кампанию сначала останавливают. */
const DELETABLE = ['draft', 'awaiting', 'stopped', 'rejected', 'failed'];

/** Черновик наружу: явный перебор полей, ни user_id, ни внутренних отметок. */
function draftView(d: AdDraft, missing: string[]) {
  return {
    id: d.id,
    state: d.state,
    objective: d.objective,
    title: d.title,
    targetUrl: d.targetUrl,
    amountRub: d.amountRub,
    dateStart: d.dateStart,
    dateEnd: d.dateEnd,
    geoRegions: d.geoRegions,
    ageFrom: d.ageFrom,
    ageTo: d.ageTo,
    sex: d.sex,
    headline: d.headline,
    body: d.body,
    cta: d.cta,
    creatives: d.creatives.map((c) => ({ url: c.url })),
    version: d.version,
    // Есть ли у кампании объекты в VK: по этому признаку кабинет решает, можно
    // ли её ещё остановить, даже если у нас записано «не запустилась».
    inVk: d.vkPlanId !== null,
    confirmedAmountRub: d.confirmedAmountRub,
    confirmedAt: d.confirmedAt,
    lastReason: d.lastReason,
    updatedAt: d.updatedAt,
    missing,
  };
}

const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 365;

/**
 * Окно сводки из строки запроса. Нечисловое, дробное, бесконечное, меньше
 * единицы или массив (?windowDays=1&windowDays=2) — не ошибка запроса, а окно по
 * умолчанию: экран не должен падать от кривой ссылки. Слишком большое — потолок.
 */
function windowDaysOf(raw: unknown): number {
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw.trim())) return DEFAULT_WINDOW_DAYS;
  const n = Number(raw.trim());
  if (n < 1) return DEFAULT_WINDOW_DAYS;
  return Math.min(n, MAX_WINDOW_DAYS);
}

function refuse(reason: VkAdsFailureReason): never {
  throw new BadRequestException({ error: reason, message: MESSAGES[reason] });
}

/**
 * Подключение рекламного кабинета VK самим пользователем.
 * Пользователь — только из токена: в теле запроса userId не читается вовсе,
 * иначе можно было бы подменить чужие ключи.
 */
@Controller('vk-ads')
@UseGuards(JwtGuard)
export class VkAdsUserController {
  private readonly log = new Logger(VkAdsUserController.name);

  constructor(
    private readonly accounts: VkAdsAccountService,
    private readonly stats: VkAdsUserStatsService,
    private readonly drafts: VkAdDraftService,
    private readonly launcher: VkAdsLaunchService,
  ) {}

  @Post('connect')
  @HttpCode(200)
  async connect(@CurrentUser() u: any, @Body() body: { clientId?: unknown; clientSecret?: unknown }) {
    const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : '';
    const clientSecret = typeof body?.clientSecret === 'string' ? body.clientSecret.trim() : '';
    // Пустое VK всё равно не примет — не тратим на это живой вызов.
    if (!clientId || !clientSecret) refuse('bad_key');

    // Сначала проверка, потом сохранение: отказ VK не должен стереть рабочее
    // прежнее подключение. Исключение из verify (не должно случаться) глотаем
    // целиком: его текст может нести тело запроса с client_secret.
    let res: Awaited<ReturnType<VkAdsClient['verify']>>;
    try {
      res = await new VkAdsClient({ clientId, clientSecret }).verify();
    } catch {
      res = { ok: false, reason: 'unavailable' };
    }
    // При отказе статус прежнего подключения не трогаем: отказ относится к НОВЫМ
    // ключам, а старые могут быть исправны.
    if (res.ok === false) refuse(res.reason);

    await this.accounts.save(u.userId, { clientId, clientSecret }, res.cabinetName);
    // После save: он обнуляет checked_at, а на экране «когда проверяли» должно быть заполнено.
    // Отметка — украшение: ключи уже сохранены, и ради неё нельзя рушить успешный ответ.
    // Текст ошибки не пишем: что бы ни бросила база, ключей в нём быть не должно, но и пользы нет.
    try {
      await this.accounts.markChecked(u.userId, true, null);
    } catch {
      this.log.warn('vk-ads-user: кабинет подключён, но отметку «проверено» записать не удалось');
    }
    return { connected: true, cabinetName: res.cabinetName };
  }

  @Get('account')
  async account(@CurrentUser() u: any) {
    const s = await this.accounts.statusFor(u.userId);
    // Явный перебор полей: добавится что-то в статус — наружу оно само не уйдёт.
    return { connected: s.connected, cabinetName: s.cabinetName, checkedAt: s.checkedAt, lastReason: s.lastReason };
  }

  /** Сводка по кампаниям пользователя; чужих данных нет по построению (user_id из токена). */
  @Get('dashboard')
  async dashboard(@CurrentUser() u: any, @Query('windowDays') windowDays?: unknown) {
    return this.stats.dashboardFor(u.userId, windowDaysOf(windowDays));
  }


  @Get('drafts')
  async listDrafts(@CurrentUser() u: any) {
    const all = await this.drafts.list(u.userId);
    return { drafts: all.map((d) => draftView(d, this.drafts.missingFields(d))) };
  }

  @Get('drafts/:id')
  async getDraft(@CurrentUser() u: any, @Param('id') id: string) {
    const d = UUID_RE.test(id) ? await this.drafts.get(u.userId, id) : null;
    // Чужой и несуществующий неотличимы: иначе по кодам ответа перебирается чужое.
    if (!d) throw new NotFoundException('Черновик не найден');
    return draftView(d, this.drafts.missingFields(d));
  }

  /**
   * Запуск кампании — ЕДИНСТВЕННОЕ место, где тратятся деньги человека.
   *
   * Заслон целиком серверный: действие приходит из кабинета, с версией и суммой
   * ровно теми, что были на экране, а подтверждение — атомарный запрос в базе.
   * У модели такого инструмента нет и быть не может (сторож — chat-tools.ad-draft.spec.ts).
   */
  @Post('drafts/:id/launch')
  @HttpCode(200)
  async launchDraft(@CurrentUser() u: any, @Param('id') id: string, @Body() body: { version?: unknown; amountRub?: unknown }) {
    const version = body?.version;
    const amountRub = body?.amountRub;
    if (!Number.isInteger(version) || (version as number) < 1) {
      throw new BadRequestException('Не передана версия черновика, которую видел человек');
    }
    if (!Number.isInteger(amountRub) || (amountRub as number) <= 0) {
      throw new BadRequestException('Не передана подтверждённая сумма в рублях');
    }
    if (!UUID_RE.test(id)) throw new NotFoundException('Черновик не найден');

    let confirmed: AdDraft;
    try {
      confirmed = await this.drafts.confirm(u.userId, id, version as number, amountRub as number);
    } catch (e) {
      if (e instanceof VkAdDraftConflictError) {
        throw new ConflictException('Черновик изменился после того, как его показали. Откройте его заново и подтвердите ещё раз.');
      }
      throw e;
    }

    let planId: number | null = null;
    try {
      planId = await this.launcher.launch(confirmed);
    } catch (e: any) {
      const reason = e?.name === 'VkAdsError' ? String(e.reason) : 'unavailable';
      this.log.warn(`vk-ads: запуск кампании не удался — ${reason}`);
      throw new BadRequestException({ error: reason, message: LAUNCH_MESSAGES[reason] ?? LAUNCH_MESSAGES.unavailable });
    }
    await this.markOnScreen(u.userId, planId, 'active_idle');
    return { state: 'running' };
  }

  @Post('drafts/:id/stop')
  @HttpCode(200)
  async stopDraft(@CurrentUser() u: any, @Param('id') id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Кампания не найдена');
    let planId: number | null = null;
    try {
      planId = await this.launcher.stop(u.userId, id);
    } catch (e: any) {
      if (e instanceof NotFoundException || e instanceof ConflictException) throw e;
      const reason = e?.name === 'VkAdsError' ? String(e.reason) : 'unavailable';
      throw new BadRequestException({ error: reason, message: LAUNCH_MESSAGES[reason] ?? LAUNCH_MESSAGES.unavailable });
    }
    await this.markOnScreen(u.userId, planId, 'paused');
    return { state: 'stopped' };
  }

  /**
   * Состояние кампании в сводке — сразу после собственного действия человека, а
   * не часовым тиком. Отметка украшает экран, но не определяет ничего: её сбой
   * не должен превращать удавшуюся остановку в ошибку на экране.
   */
  private async markOnScreen(userId: string, planId: number | null, state: 'paused' | 'active_idle'): Promise<void> {
    if (!planId) return;
    try {
      await this.stats.markOwnAction(userId, planId, state);
    } catch {
      this.log.warn('vk-ads: состояние кампании в сводке не отмечено — подтянется часовой сверкой');
    }
  }

  @Delete('drafts/:id')
  @HttpCode(204)
  async deleteDraft(@CurrentUser() u: any, @Param('id') id: string): Promise<void> {
    const d = UUID_RE.test(id) ? await this.drafts.get(u.userId, id) : null;
    if (!d) throw new NotFoundException('Черновик не найден');
    if (!DELETABLE.includes(d.state)) {
      throw new ConflictException('Кампания ещё идёт. Сначала остановите её, потом удаляйте.');
    }
    await this.drafts.remove(u.userId, id);
  }

  // Мы лишь забываем ключи у себя; приложение в кабинете VK остаётся и отзывается там.
  @Delete('account')
  @HttpCode(204)
  async disconnect(@CurrentUser() u: any, @Query('stopRunning') stopRunning?: unknown): Promise<void> {
    // Пока кампания идёт, стирать ключи нельзя: после этого мы не можем ни
    // остановить её, ни прочитать по ней цифры, а деньги она тратит (§5 спеки).
    const live = await this.drafts.runningFor(u.userId);
    if (live.length && String(stopRunning ?? '') !== '1') {
      throw new ConflictException({
        error: 'campaigns_running',
        count: live.length,
        message: 'Сейчас идёт реклама. Её нужно остановить — тогда отключим кабинет.',
      });
    }
    for (const d of live) {
      try {
        await this.launcher.stop(u.userId, d.id);
      } catch (e: any) {
        // Ключ уже отозван у самого VK: остановить мы всё равно не можем, и
        // держать у себя мёртвую копию ключа незачем — отключаем.
        const reason = e?.name === 'VkAdsError' ? String(e.reason) : 'unavailable';
        if (reason !== 'bad_key' && reason !== 'no_rights') throw e;
        this.log.warn('vk-ads: кампанию не остановить — доступ отозван в VK');
      }
    }
    await this.accounts.forget(u.userId);
  }
}
