import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Logger, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtGuard } from '../common/guards/jwt.guard';
import { VkAdsAccountService, VkAdsFailureReason } from './vk-ads-account.service';
import { VkAdsClient } from './vk-ads.client';
import { VkAdsUserStatsService } from './vk-ads-user-stats.service';

/** Тексты человеку — по коду причины; свободный текст VK наружу не идёт никогда. */
const MESSAGES: Record<VkAdsFailureReason, string> = {
  bad_key: 'VK не принял этот ключ. Проверьте, что скопировали client_id и client_secret целиком и из того же приложения.',
  no_rights: 'Ключ принят, но у него нет доступа к статистике кабинета. Проверьте права приложения в кабинете VK.',
  unavailable: 'VK сейчас не отвечает. Попробуйте ещё раз через несколько минут.',
};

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

  // Мы лишь забываем ключи у себя; приложение в кабинете VK остаётся и отзывается там.
  @Delete('account')
  @HttpCode(204)
  async disconnect(@CurrentUser() u: any): Promise<void> {
    await this.accounts.forget(u.userId);
  }
}
