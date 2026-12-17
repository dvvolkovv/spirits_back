import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtGuard } from '../common/guards/jwt.guard';
import { VkAdsAccountService, VkAdsFailureReason } from './vk-ads-account.service';
import { VkAdsClient } from './vk-ads.client';

/** Тексты человеку — по коду причины; свободный текст VK наружу не идёт никогда. */
const MESSAGES: Record<VkAdsFailureReason, string> = {
  bad_key: 'VK не принял этот ключ. Проверьте, что скопировали client_id и client_secret целиком и из того же приложения.',
  no_rights: 'Ключ принят, но у него нет доступа к статистике кабинета. Проверьте права приложения в кабинете VK.',
  unavailable: 'VK сейчас не отвечает. Попробуйте ещё раз через несколько минут.',
};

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
  constructor(private readonly accounts: VkAdsAccountService) {}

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
    if (!res.ok) refuse(res.reason);

    await this.accounts.save(u.userId, { clientId, clientSecret }, res.cabinetName);
    // После save: он обнуляет checked_at, а на экране «когда проверяли» должно быть заполнено.
    await this.accounts.markChecked(u.userId, true, null);
    return { connected: true, cabinetName: res.cabinetName };
  }

  @Get('account')
  async account(@CurrentUser() u: any) {
    const s = await this.accounts.statusFor(u.userId);
    // Явный перебор полей: добавится что-то в статус — наружу оно само не уйдёт.
    return { connected: s.connected, cabinetName: s.cabinetName, checkedAt: s.checkedAt, lastReason: s.lastReason };
  }

  // Мы лишь забываем ключи у себя; приложение в кабинете VK остаётся и отзывается там.
  @Delete('account')
  @HttpCode(204)
  async disconnect(@CurrentUser() u: any): Promise<void> {
    await this.accounts.forget(u.userId);
  }
}
