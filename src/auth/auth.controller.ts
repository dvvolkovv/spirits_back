import { Body, Controller, Delete, Get, Post, Param, Query, Req, Res, HttpStatus, Logger, OnModuleInit, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthService } from './auth.service';
import { EmailService } from './email.service';
import { OAuthGoogleService } from './oauth-google.service';
import { OAuthYandexService } from './oauth-yandex.service';
import { OAuthAppleService } from './oauth-apple.service';
import { IdentityService } from '../identity/identity.service';
import { JwtService } from '../common/services/jwt.service';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RedisService } from '../common/services/redis.service';
import { DevicesService } from '../devices/devices.service';
import { emailCodeKey } from './email-code';
import { PgService } from '../common/services/pg.service';
import { verifyInitData } from '../tma/init-data';
import { DEBUG_SECRET_HEADER, isDebugConfigured, isDebugRequestAllowed, isTestEmail } from './debug-access';
import { DeletionCancelledError, DeletionRetryError } from '../account-deletion/account-deletion.safe';

/**
 * Ответ check-code, когда лимит попыток исчерпан и код погашен (sms-code.ts).
 * Подстрока «Code not found» — для уже выложенного веб-клиента: по ней он
 * говорит человеку «Код не найден. Запросите новый код».
 */
export const TOO_MANY_ATTEMPTS_ERROR = 'Too many attempts. Code not found, request a new code';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type',
};

@Controller('')
export class AuthController implements OnModuleInit {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly email: EmailService,
    private readonly identity: IdentityService,
    private readonly jwt: JwtService,
    private readonly redis: RedisService,
    private readonly googleOAuth: OAuthGoogleService,
    private readonly yandexOAuth: OAuthYandexService,
    private readonly appleOAuth: OAuthAppleService,
    private readonly devices: DevicesService,
    private readonly pg: PgService,
  ) {}

  onModuleInit() {
    // Флаг включён, а секрета нет — ручки молча отвечают 404, и смоук краснеет
    // без объяснений. Одна строка в логе на старте экономит поиск причины.
    if (process.env.DEBUG_SMS_CODES === 'true' && !isDebugConfigured()) {
      this.logger.warn('DEBUG_SMS_CODES=true, но DEBUG_SECRET не задан или короче 32 знаков — debug-ручки выключены');
    }
  }

  // SMS OTP request — UUID hardcoded to match frontend
  @Get('898c938d-f094-455c-86af-969617e62f7a/sms/:phone')
  async sendSms(
    @Param('phone') phone: string,
    @Query('sid') sid: string,
    @Query('src') src: string,
    @Query('nosms') nosms: string,
    @Query('lang') lang: string,
    @Query('resend') resend: string,
    @Res() res: Response,
  ) {
    // ?nosms=1 — маркер автоматического вызова (Claude-ceremony/тесты): для
    // «двойного» номера 79656445804 глушит реальную SMS (код берётся из Redis).
    // На обычный вход владельца (без флага) SMS уходит. См. auth.service.
    //
    // ?resend=1 — человек ЯВНО просит выслать код ещё раз. Без него живой код в
    // Redis гасит отправку молча, и кнопка «выслать ещё раз» показывала бы
    // «отправили», ничего не отправив (ответ 200 одинаков для sent/exists).
    // Потолки отправки действуют как обычно — они и есть защита от злоупотребления.
    const result = await this.authService.requestSmsCode(phone, sid, src, {
      suppressSms: nosms === '1' || nosms === 'true',
      lang,
      resend: resend === '1' || resend === 'true',
    });
    if (result.status === 'invalid_phone') {
      return res.set(CORS).status(400).json({ error: 'invalid_phone' });
    }
    if (result.status === 'rate_limited') {
      // Срок — и заголовком, и в теле: клиенты читают тело, а заголовок —
      // стандартный способ сказать то же самое всем остальным.
      return res.set(CORS).set('Retry-After', String(result.retryAfterSec)).status(429)
        .json({ error: 'too_many_requests', retryAfterSec: result.retryAfterSec });
    }
    if (result.status === 'blocked') {
      return res.set(CORS).status(403).send('User blocked');
    }
    // sent, exists и suppressed (новому номеру закрыт общий потолок SMS)
    // отвечают одинаково: по разнице нельзя узнать, зарегистрирован ли номер.
    return res.set(CORS).status(200).send('SMS sent');
  }

  @Post('a376a8ed-3bf7-4f23-aaa5-236eea72871b/check-code')
  async checkCodePost(
    @Body() body: { phone?: string; code?: string; sid?: string; src?: string },
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.checkCode(body?.phone ?? '', body?.code ?? '', body?.sid, body?.src, req, res);
  }

  // Legacy-совместимость для уже выложенных клиентов. Новый клиент использует
  // POST выше, чтобы одноразовый код не попадал в URL и access-логи.
  @Get('a376a8ed-3bf7-4f23-aaa5-236eea72871b/check-code/:phone/:code')
  async checkCode(
    @Param('phone') phone: string,
    @Param('code') code: string,
    @Query('sid') sid: string,
    @Query('src') src: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const result = await this.authService.checkCode(phone, code, sid, src);
    if (result.status === 'too_many_attempts') {
      // Тот же 401, что у неверного кода: мобилка разбирает отказ по статусу.
      // Текст отличим, а «Code not found» в нём веб-клиент показывает как
      // «Код не найден. Запросите новый код» — ровно то, что теперь нужно.
      return res.set(CORS).status(401).json({ error: TOO_MANY_ATTEMPTS_ERROR, reason: 'too_many_attempts' });
    }
    if (result.status !== 'ok') {
      return res.set(CORS).status(401).json({ error: 'Invalid or expired code' });
    }
    // У телефонной регистрации внутренний идентификатор — сам номер.
    void this.devices.record(phone, req.headers['user-agent']);
    return res.set(CORS).status(200).json(result.tokens);
  }

  // Refresh token
  @Post('auth/refresh')
  async refresh(@Req() req: Request, @Res() res: Response) {
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing token' });
    }
    const token = authHeader.substring(7);
    const result = await this.authService.refreshTokens(token);
    if (!result) {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }
    // userId наружу не уходит: он нужен только для записи устройства, а форма
    // ответа читается уже выложенными клиентами и меняться не должна.
    const { userId, ...tokens } = result;
    void this.devices.record(userId, req.headers['user-agent']);
    return res.status(200).json(tokens);
  }

  // ── Debug-ручки (/webhook/debug/*) ──────────────────────────────────────
  // Работают только при DEBUG_SMS_CODES=true, непустом DEBUG_SECRET (≥32 знаков)
  // и совпадающем заголовке X-Debug-Secret; иначе — 404, будто ручки нет.
  // Почему так и где взять секрет — src/auth/debug-access.ts и CLAUDE.md.

  /** Код входа из Redis для номера из белого списка. */
  @Get('debug/sms-code/:phone')
  async debugSmsCode(@Param('phone') phone: string, @Req() req: Request, @Res() res: Response) {
    if (!this.debugAllowed(req)) return this.debugNotFound(res);
    if (!this.isTestPhone(phone)) {
      return res.status(403).json({ error: 'Phone not in whitelist' });
    }
    const code = await this.authService.getDebugCode(phone);
    if (!code) return res.status(404).json({ error: 'No code' });
    return res.status(200).json({ code });
  }

  /** Активный токен ссылки входа для тестовой почты (см. isTestEmail). */
  @Get('debug/email-token/:email')
  async debugEmailToken(@Param('email') email: string, @Req() req: Request, @Res() res: Response) {
    if (!this.debugAllowed(req)) return this.debugNotFound(res);
    const normalized = email.trim().toLowerCase();
    if (!isTestEmail(normalized)) {
      return res.status(403).json({ error: 'Email not in whitelist' });
    }
    // Search active ml-* tokens for this email
    const allKeys = await this.redis.keys('ml-*');
    for (const key of allKeys) {
      // Skip rate-limit keys (ml-rate-*)
      if (key.startsWith('ml-rate-')) continue;
      const v = await this.redis.get(key);
      if (v === normalized) {
        // Код из того же письма — для e2e входа по коду (email-code.ts).
        const code = await this.redis.get(emailCodeKey(normalized));
        return res.status(200).json({ token: key.slice(3), email: v, code });
      }
    }
    return res.status(404).json({ error: 'no active token' });
  }

  /**
   * Debug: изменить баланс тестового пользователя (только для E2E-тестов).
   */
  @Post('debug/add-tokens/:phone/:amount')
  async debugAddTokens(
    @Param('phone') phone: string,
    @Param('amount') amount: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!this.debugAllowed(req)) return this.debugNotFound(res);
    if (!this.isTestPhone(phone)) {
      return res.status(403).json({ error: 'Phone not in whitelist' });
    }
    const delta = parseInt(amount, 10);
    if (Number.isNaN(delta)) {
      return res.status(400).json({ error: 'Invalid amount' });
    }
    try {
      const result = await this.authService.debugAddTokens(phone, delta);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Internal error' });
    }
  }

  @Post('auth/email/request')
  async emailRequest(@Body() body: { email?: string }, @Res() res: Response) {
    const rawEmail = (body?.email || '').trim().toLowerCase();
    if (!rawEmail || !rawEmail.includes('@')) {
      return res.set(CORS).status(400).json({ error: 'invalid email' });
    }
    if (this.email.isTempmail(rawEmail)) {
      return res.set(CORS).status(400).json({ error: 'tempmail_blocked', message: 'Используйте постоянную почту' });
    }
    const quota = await this.email.takeSendQuota(rawEmail);
    if (quota.kind === 'limited') {
      // error и reason — прежние: веб разбирает error === 'rate_limit',
      // мобилка — статус 429. Срок — дополнительно.
      return res.set(CORS).set('Retry-After', String(quota.retryAfterSec)).status(429)
        .json({ error: 'rate_limit', reason: 'per_email', retryAfterSec: quota.retryAfterSec });
    }
    if (quota.kind === 'suppressed') {
      // Общий потолок писем закрыт: ответ как при успехе, письма нет (email.service.ts).
      return res.set(CORS).status(200).json({ sent: true });
    }
    const token = await this.email.generateMagicToken(rawEmail);
    // Код — для вкладки, где запрашивали вход: ссылка часто открывается в
    // другом браузере, и вход случается там (email-code.ts).
    const code = await this.email.generateLoginCode(rawEmail);
    try {
      await this.email.sendMagicLink(rawEmail, token, code);
    } catch (e) {
      // Внятный код вместо необработанного 500: экран входа покажет
      // «Не удалось отправить ссылку», и человек поймёт, что надо повторить,
      // вместо того чтобы смотреть на вечный спиннер (инцидент 2026-08-07).
      this.logger.error(`magic-link не отправлен на ${rawEmail}: ${(e as Error).message}`);
      return res.set(CORS).status(502).json({ error: 'mail_failed' });
    }
    return res.set(CORS).status(200).json({ sent: true });
  }

  /**
   * Вход по коду из письма — в той же вкладке, где запрашивали письмо.
   * Ответ — как у ссылки для XHR (emailConfirm с Accept: application/json):
   * токены, либо 409 link_required — почта указана в анкете другого
   * аккаунта, экран /auth/link предложит привязку.
   */
  @Post('auth/email/verify-code')
  async emailVerifyCode(@Body() body: { email?: string; code?: string }, @Req() req: Request, @Res() res: Response) {
    const email = (body?.email || '').trim().toLowerCase();
    const code = (body?.code || '').replace(/[\s-]/g, '');
    if (!email.includes('@') || !/^\d{6}$/.test(code)) {
      return res.set(CORS).status(400).json({ error: 'invalid' });
    }
    const check = await this.email.verifyLoginCode(email, code);
    if (check === 'too_many_attempts') return res.set(CORS).status(401).json({ error: 'too_many_attempts' });
    if (check !== 'ok') return res.set(CORS).status(401).json({ error: 'invalid_code' });

    const resolved = await this.identity.resolveOrCreate('email', { email });
    if (resolved.status === 'link_required') {
      const ticket = await this.identity.issueLinkTicket('email', { email }, resolved.candidateUserId);
      return res.set(CORS).status(409).json({
        error: 'link_required',
        phoneHint: resolved.phoneHint,
        linkTicket: ticket,
      });
    }
    const { userId, isNew } = resolved;
    void this.devices.record(userId, req.headers['user-agent']);
    this.logger.log(`email login by code: ${email} → ${userId}`);
    return res.set(CORS).status(200).json({
      'access-token':  this.jwt.signAccess(userId),
      'refresh-token': this.jwt.signRefresh(userId),
      // Как у SMS (check-code): фронт фиксирует регистрацию в VK-пикселе.
      'is-new-user': isNew === true,
    });
  }

  /**
   * Подтверждение анкетной почты: адрес становится способом входа.
   *
   * Публичный, без JwtGuard, и это не упущение. Письмо открывают в почтовом
   * клиенте на телефоне, а в Linkeon вошли в браузере на ноутбуке — требование
   * JWT означало бы, что подтверждение работает только у тех, кто читает почту
   * в том же браузере. Владение аккаунтом доказано раньше: userId лежит внутри
   * одноразового токена, который мы сами положили в Redis, когда человек был
   * авторизован (см. profile.controller → offerEmailAsLogin).
   *
   * В отличие от /auth/email/confirm этот эндпоинт НЕ впускает в аккаунт и
   * токенов не выдаёт — он только добавляет способ входа.
   */
  @Get('auth/email/verify')
  async emailVerify(@Query('token') token: string, @Res() res: Response) {
    const page = (title: string, body: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
      `<body style="font-family:system-ui;padding:40px;text-align:center">` +
      `<h1 style="font-size:20px">${title}</h1><p style="color:#555">${body}</p></body></html>`;

    // Проверка здесь, а не только в сервисе: эндпоинт публичный, и пустой
    // параметр не должен доезжать до привязки даже при подменённом сервисе.
    const data = token ? await this.email.consumeVerifyToken(token) : null;
    if (!data) {
      return res.set(CORS).status(400).type('html')
        .send(page('Ссылка устарела', 'Она действует сутки и срабатывает один раз. Укажите почту заново — придёт новая.'));
    }

    const r = await this.identity.linkMethod(data.userId, 'email', { email: data.email });
    if (!r.ok) {
      const reason = (r as any).reason;
      this.logger.warn(`email verify: linkMethod вернул ${reason} для ${data.userId}`);
      const explain = reason === 'conflict'
        ? 'Этот адрес уже стал входом в другой аккаунт. Войдите по нему или укажите другую почту.'
        : 'Не удалось подтвердить адрес. Попробуйте указать почту заново.';
      return res.set(CORS).status(409).type('html').send(page('Подтвердить не вышло', explain));
    }

    this.logger.log(`email verified as login: ${data.email} → ${data.userId}`);
    return res.set(CORS).status(200).type('html')
      .send(page('Почта подтверждена', 'Теперь в linkeon.io можно входить и по ней — аккаунт тот же, история и баланс на месте.'));
  }

  @Get('auth/email/confirm')
  async emailConfirm(@Query('token') token: string, @Req() req: Request, @Res() res: Response) {
    const email = token ? await this.email.consumeMagicToken(token) : null;
    if (!email) {
      if ((req.headers['accept'] || '').includes('application/json')) {
        return res.set(CORS).status(400).json({ error: 'link_expired' });
      }
      // Ссылка живёт 10 минут и срабатывает один раз. Раньше здесь была голая
      // страница без единой кнопки — 18.12.2026 человек открыл письмо через
      // час и дважды упёрся в неё. Страница кабинета переведена на все языки
      // и ведёт на экран входа. Адрес относительный: тот же хост, что у
      // ссылки, — и на test, и на проде.
      return res.set(CORS).redirect(302, '/auth/email/confirm?expired=1');
    }
    const resolved = await this.identity.resolveOrCreate('email', { email });
    if (resolved.status === 'link_required') {
      const ticket = await this.identity.issueLinkTicket('email', { email }, resolved.candidateUserId);
      if ((req.headers['accept'] || '').includes('application/json')) {
        return res.set(CORS).status(409).json({
          error: 'link_required',
          phoneHint: resolved.phoneHint,
          linkTicket: ticket,
        });
      }
      // Прямой клик по ссылке из письма: уводим на экран фронта, который
      // объяснит выбор. Отдать здесь токены нельзя — аккаунта ещё нет.
      const base = (process.env.BACKEND_URL || 'https://my.linkeon.io').replace(/\/$/, '');
      const qs = `ticket=${encodeURIComponent(ticket)}&hint=${encodeURIComponent(resolved.phoneHint)}`;
      return res.set(CORS).redirect(302, `${base}/auth/link?${qs}`);
    }
    const { userId } = resolved;
    void this.devices.record(userId, req.headers['user-agent']);
    const tokens = {
      'access-token':  this.jwt.signAccess(userId),
      'refresh-token': this.jwt.signRefresh(userId),
    };
    // JSON для XHR-ответа, HTML с inline-script для прямого клика по ссылке
    if ((req.headers['accept'] || '').includes('application/json')) {
      return res.set(CORS).status(200).json(tokens);
    }
    const escapedAccess  = JSON.stringify(tokens['access-token']);
    const escapedRefresh = JSON.stringify(tokens['refresh-token']);
    // Минимальный userData чтобы AuthContext инициализировался (он требует и authToken, и userData;
    // профиль подтянется через apiClient после монтирования).
    const userDataBlob = JSON.stringify({
      id: userId,
      phone: '',
      profile: { values: [], beliefs: [], desires: [], intentions: [], completion: 0 },
    });
    const escapedUserData = JSON.stringify(userDataBlob);
    res.set(CORS).status(200).type('html').send(`
<!doctype html>
<html><head><meta charset="utf-8"><title>Вход выполнен</title></head>
<body style="font-family:system-ui;padding:40px;text-align:center">
<p>Заходим...</p>
<script>
try {
  localStorage.setItem('jwt_access_token', ${escapedAccess});
  localStorage.setItem('jwt_refresh_token', ${escapedRefresh});
  localStorage.setItem('authToken', ${escapedAccess});
  localStorage.setItem('userData', ${escapedUserData});
} catch(e) {}
location.replace('/chat');
</script>
</body></html>
    `);
  }

  @Post('auth/email/login')
  async emailLogin(@Body() body: { email?: string; password?: string }, @Res() res: Response) {
    const email = (body?.email || '').trim().toLowerCase();
    const password = body?.password;
    if (!email || !password) return res.set(CORS).status(400).json({ error: 'missing fields' });

    const idResult = await this.identity.findIdentityByEmail(email);
    if (!idResult) return res.set(CORS).status(401).json({ error: 'invalid credentials' });
    const userId = idResult.userId;

    const hash = await this.identity.getUserPasswordHash(userId);
    if (!hash) return res.set(CORS).status(401).json({ error: 'no password set' });

    const ok = await this.email.verifyPassword(password, hash);
    if (!ok) return res.set(CORS).status(401).json({ error: 'invalid credentials' });

    await this.identity.touchIdentity('email', email);

    return res.set(CORS).status(200).json({
      'access-token':  this.jwt.signAccess(userId),
      'refresh-token': this.jwt.signRefresh(userId),
    });
  }

  @UseGuards(JwtGuard)
  @Post('auth/email/set-password')
  async setPassword(@Body() body: { password?: string }, @Req() req: any, @Res() res: Response) {
    const password = body?.password;
    if (!password || password.length < 8) {
      return res.set(CORS).status(400).json({ error: 'password must be 8+ chars' });
    }
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });

    const hash = await this.email.hashPassword(password);
    await this.identity.setUserPasswordHash(userId, hash);
    return res.set(CORS).status(200).json({ ok: true });
  }

  @Post('auth/oauth/init')
  async oauthInit(@Body() body: { provider?: string; intent?: 'login' | 'link' }, @Req() req: any, @Res() res: Response) {
    const provider = body?.provider;
    if (provider !== 'google' && provider !== 'yandex') {
      return res.set(CORS).status(400).json({ error: 'invalid provider' });
    }
    const intent = body?.intent === 'link' ? 'link' : 'login';

    let userId: string | undefined;
    if (intent === 'link') {
      const authHeader = req.headers['authorization'];
      if (!authHeader?.startsWith('Bearer ')) {
        return res.set(CORS).status(401).json({ error: 'auth required for link' });
      }
      try {
        // Только токен доступа: иначе к чужому аккаунту можно было бы
        // привязать свой Google токеном продуктов с релея.
        const payload = this.jwt.verifyAccess(authHeader.substring(7));
        userId = payload.userId;
      } catch {
        return res.set(CORS).status(401).json({ error: 'invalid token' });
      }
    }

    const state = require('crypto').randomBytes(24).toString('base64url');
    await this.redis.set(`oauth-state-${state}`, JSON.stringify({ provider, intent, userId }), 300);

    let authorizeUrl: string;
    if (provider === 'google') {
      authorizeUrl = this.googleOAuth.buildAuthorizeUrl(state);
    } else {
      authorizeUrl = this.yandexOAuth.buildAuthorizeUrl(state);
    }

    return res.set(CORS).status(200).json({ authorizeUrl });
  }

  @Post('auth/oauth/google')
  async oauthGoogle(@Body() body: { code?: string; state?: string }, @Res() res: Response, @Req() req?: Request) {
    const { code, state } = body || {};
    if (!code || !state) return res.set(CORS).status(400).json({ error: 'missing code/state' });

    const stateRaw = await this.redis.get(`oauth-state-${state}`);
    if (!stateRaw) return res.set(CORS).status(400).json({ error: 'state expired' });
    await this.redis.del(`oauth-state-${state}`);
    const stateData = JSON.parse(stateRaw);
    if (stateData.provider !== 'google') return res.set(CORS).status(400).json({ error: 'state mismatch' });

    let userInfo;
    try {
      userInfo = await this.googleOAuth.exchangeCodeForUserinfo(code);
    } catch (e: any) {
      return res.set(CORS).status(400).json({ error: 'google exchange failed', detail: e.message });
    }

    if (stateData.intent === 'link' && stateData.userId) {
      const r = await this.identity.linkMethod(stateData.userId, 'google', userInfo);
      if (!r.ok) {
        const rFail = r as { ok: false; reason: 'conflict' | 'invalid'; conflictUserId?: string };
        if (rFail.reason === 'conflict' && rFail.conflictUserId) {
          const mergeToken = require('crypto').randomBytes(24).toString('base64url');
          const conflictTokens = await this.identity.getTokenBalance(rFail.conflictUserId);
          await this.redis.set(`merge-token-${mergeToken}`, JSON.stringify({ targetUserId: stateData.userId, conflictUserId: rFail.conflictUserId }), 1800);
          return res.set(CORS).status(409).json({ error: 'conflict', mergeToken, conflictTokens });
        }
        return res.set(CORS).status(409).json({ error: 'conflict' });
      }
      return res.set(CORS).status(200).json({ linked: true });
    }

    const resolved = await this.identity.resolveOrCreate('google', userInfo);
    if (resolved.status === 'link_required') {
      const ticket = await this.identity.issueLinkTicket('google', userInfo, resolved.candidateUserId);
      return res.set(CORS).status(409).json({
        error: 'link_required',
        phoneHint: resolved.phoneHint,
        linkTicket: ticket,
      });
    }
    const { userId } = resolved;
    void this.devices.record(userId, req?.headers['user-agent']);
    return res.set(CORS).status(200).json({
      'access-token':  this.jwt.signAccess(userId),
      'refresh-token': this.jwt.signRefresh(userId),
    });
  }

  @Post('auth/oauth/yandex')
  async oauthYandex(@Body() body: { code?: string; state?: string }, @Res() res: Response, @Req() req?: Request) {
    const { code, state } = body || {};
    if (!code || !state) return res.set(CORS).status(400).json({ error: 'missing code/state' });

    const stateRaw = await this.redis.get(`oauth-state-${state}`);
    if (!stateRaw) return res.set(CORS).status(400).json({ error: 'state expired' });
    await this.redis.del(`oauth-state-${state}`);
    const stateData = JSON.parse(stateRaw);
    if (stateData.provider !== 'yandex') return res.set(CORS).status(400).json({ error: 'state mismatch' });

    let userInfo;
    try {
      userInfo = await this.yandexOAuth.exchangeCodeForUserinfo(code);
    } catch (e: any) {
      return res.set(CORS).status(400).json({ error: 'yandex exchange failed', detail: e.message });
    }

    if (stateData.intent === 'link' && stateData.userId) {
      const r = await this.identity.linkMethod(stateData.userId, 'yandex', userInfo);
      if (!r.ok) {
        const rFail = r as { ok: false; reason: 'conflict' | 'invalid'; conflictUserId?: string };
        if (rFail.reason === 'conflict' && rFail.conflictUserId) {
          const mergeToken = require('crypto').randomBytes(24).toString('base64url');
          const conflictTokens = await this.identity.getTokenBalance(rFail.conflictUserId);
          await this.redis.set(`merge-token-${mergeToken}`, JSON.stringify({ targetUserId: stateData.userId, conflictUserId: rFail.conflictUserId }), 1800);
          return res.set(CORS).status(409).json({ error: 'conflict', mergeToken, conflictTokens });
        }
        return res.set(CORS).status(409).json({ error: 'conflict' });
      }
      return res.set(CORS).status(200).json({ linked: true });
    }

    const resolved = await this.identity.resolveOrCreate('yandex', userInfo);
    if (resolved.status === 'link_required') {
      const ticket = await this.identity.issueLinkTicket('yandex', userInfo, resolved.candidateUserId);
      return res.set(CORS).status(409).json({
        error: 'link_required',
        phoneHint: resolved.phoneHint,
        linkTicket: ticket,
      });
    }
    const { userId } = resolved;
    void this.devices.record(userId, req?.headers['user-agent']);
    return res.set(CORS).status(200).json({
      'access-token':  this.jwt.signAccess(userId),
      'refresh-token': this.jwt.signRefresh(userId),
    });
  }

  /**
   * Нативный вход через Apple.
   *
   * Отдельный путь от /auth/oauth/*: у Apple на устройстве нет ни обмена кода,
   * ни redirect_uri — системный диалог сразу отдаёт подписанный identityToken.
   * Гонять его через общий OAuth-флоу означало бы городить state и колбэк там,
   * где они не нужны.
   *
   * `fullName` присылается ТОЛЬКО при самой первой авторизации: Apple второй
   * раз имя не отдаёт ни при каких условиях. Поэтому его сохраняем сразу и
   * никогда не ждём повторно.
   *
   * Поддерживает и вход, и привязку к существующему аккаунту — как остальные
   * провайдеры: с Bearer-токеном это привязка, без него вход.
   */
  @Post('auth/apple/native')
  async appleNative(
    @Body() body: { identityToken?: string; fullName?: string; authorizationCode?: string },
    @Req() req: any,
    @Res() res: Response,
  ) {
    const identityToken = body?.identityToken;
    if (!identityToken) {
      return res.set(CORS).status(400).json({ error: 'missing identityToken' });
    }

    let userInfo: { sub: string; email: string; emailVerified: boolean };
    try {
      userInfo = await this.appleOAuth.verifyIdentityToken(identityToken);
    } catch (e: any) {
      // Неверная подпись, чужой aud, протухший токен — всё это 401, а не 400:
      // запрос сформирован правильно, не принят именно предъявленный токен.
      return res.set(CORS).status(401).json({ error: 'invalid apple token', detail: e.message });
    }

    // Привязка к текущему аккаунту, если пришли с Bearer.
    const authHeader = req.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
      let userId: string | undefined;
      try {
        userId = this.jwt.verifyAccess(authHeader.substring(7)).userId;
      } catch {
        return res.set(CORS).status(401).json({ error: 'invalid token' });
      }
      const r = await this.identity.linkMethod(userId!, 'apple', userInfo);
      if (!r.ok) {
        const rFail = r as { ok: false; reason: 'conflict' | 'invalid'; conflictUserId?: string };
        if (rFail.reason === 'conflict' && rFail.conflictUserId) {
          const mergeToken = require('crypto').randomBytes(24).toString('base64url');
          const conflictTokens = await this.identity.getTokenBalance(rFail.conflictUserId);
          await this.redis.set(
            `merge-token-${mergeToken}`,
            JSON.stringify({ targetUserId: userId, conflictUserId: rFail.conflictUserId }),
            1800,
          );
          return res.set(CORS).status(409).json({ error: 'conflict', mergeToken, conflictTokens });
        }
        return res.set(CORS).status(409).json({ error: 'conflict' });
      }
      return res.set(CORS).status(200).json({ linked: true });
    }

    const resolved = await this.identity.resolveOrCreate('apple', userInfo);
    if (resolved.status === 'link_required') {
      const ticket = await this.identity.issueLinkTicket('apple', userInfo, resolved.candidateUserId);
      return res.set(CORS).status(409).json({
        error: 'link_required',
        phoneHint: resolved.phoneHint,
        linkTicket: ticket,
      });
    }
    const { userId, isNew } = resolved;
    void this.devices.record(userId, req.headers['user-agent']);

    // Обмен кода на refresh-токен — ради будущего отзыва при удалении
    // аккаунта: Apple требует этого, а по identityToken отозвать нельзя.
    // Код одноразовый, поэтому меняем при первом же входе и сохраняем.
    // Неудача обмена вход НЕ срывает: человек уже подтвердил его в диалоге,
    // а отзыв — наша забота, не его.
    const code = (body?.authorizationCode || '').trim();
    if (code) {
      const refresh = await this.appleOAuth.exchangeCodeForRefreshToken(
        code,
        this.appleOAuth.primaryClientId(),
      );
      if (refresh) {
        await this.identity
          .saveProviderRefreshToken('apple', userInfo.sub, refresh)
          .catch((e: any) => this.logger.warn(`refresh-токен Apple не сохранён: ${e.message}`));
      }
    }

    // Имя приходит один-единственный раз — при первом входе. Записываем сразу
    // и только если своего имени у профиля ещё нет: перетирать то, что человек
    // указал сам, нельзя.
    const fullName = (body?.fullName || '').trim();
    if (isNew && fullName) {
      try {
        await this.identity.setDisplayNameIfEmpty(userId, fullName);
      } catch (e: any) {
        // Имя — не повод не пустить в приложение.
        this.logger?.warn?.(`имя из Apple не сохранилось: ${e.message}`);
      }
    }

    return res.set(CORS).status(200).json({
      'access-token':  this.jwt.signAccess(userId),
      'refresh-token': this.jwt.signRefresh(userId),
    });
  }

  @UseGuards(JwtGuard)
  @Post('auth/identities/merge')
  async mergeAccounts(@Body() body: { mergeToken?: string }, @Req() req: any, @Res() res: Response) {
    const targetUserId = req.user?.userId;
    if (!targetUserId) return res.set(CORS).status(401).json({ error: 'unauthorized' });
    const { mergeToken } = body || {};
    if (!mergeToken) return res.set(CORS).status(400).json({ error: 'missing mergeToken' });

    const raw = await this.redis.get(`merge-token-${mergeToken}`);
    if (!raw) return res.set(CORS).status(400).json({ error: 'mergeToken expired or invalid' });
    const { targetUserId: storedTarget, conflictUserId } = JSON.parse(raw);
    if (storedTarget !== targetUserId) return res.set(CORS).status(403).json({ error: 'token mismatch' });

    // T19-M1: ошибки deletion-pipeline маппим явно, иначе их проглатывал
    // глобальный фильтр в 500, а токен бывал уже потреблён.
    //
    // DeletionRetryError (нештатный стоп / ядро у loser / db-сбой) — исход
    // retryable: 503 {retryable:true} и токен НЕ потребляем, чтобы повторный
    // запрос с тем же mergeToken довёл merge до конца. Форма «не потреблять»
    // выбрана вместо переиздания токена: mergeToken живёт в redis TTL 30 минут
    // и привязан к паре (targetUserId, conflictUserId) — пока merge не завершён,
    // пара не устарела, а mergeAccounts идемпотентен (Task 19): поколение
    // переиспользуется, баланс не задваивается, выполненные стопы не
    // переисполняются.
    //
    // DeletionCancelledError — терминальный исход (loser реактивирован,
    // слияние отменено): 409, токен потребляем, путь дальше — новый
    // конфликт-флоу с новой выдачей mergeToken. JWT на такой исход не выдаём.
    let survivorUserId: string;
    try {
      ({ survivorUserId } = await this.identity.mergeAccounts(conflictUserId, targetUserId));
    } catch (e) {
      if (e instanceof DeletionCancelledError) {
        await this.redis.del(`merge-token-${mergeToken}`);
        return res.set(CORS).status(409).json({ error: 'merge cancelled' });
      }
      if (e instanceof DeletionRetryError) {
        // Без идентификаторов в логе: internal_id телефонного аккаунта — сам
        // номер (PII).
        this.logger.warn(`merge отложен (retryable, kind=${e.kind})`);
        return res.set(CORS).status(503).json({ error: 'merge_unavailable', retryable: true });
      }
      throw e;
    }
    // Успех (и только успех с терминальной отменой) потребляет токен.
    await this.redis.del(`merge-token-${mergeToken}`);

    // Выживает старший аккаунт. Если это не тот, под которым юзер залогинен, его
    // текущий JWT указывает на удалённый аккаунт — выдаём свежую пару на
    // survivor, фронт её подменит.
    if (survivorUserId !== targetUserId) {
      return res.set(CORS).status(200).json({
        merged: true,
        'access-token': this.jwt.signAccess(survivorUserId),
        'refresh-token': this.jwt.signRefresh(survivorUserId),
      });
    }
    return res.set(CORS).status(200).json({ merged: true });
  }

  /**
   * Привязать почту/OAuth из билета к аккаунту, в который человек только что
   * вошёл по SMS. Два доказательства сходятся здесь: билет подтверждает
   * владение ящиком, JWT — владение аккаунтом.
   */
  @UseGuards(JwtGuard)
  @Post('auth/link/attach')
  async linkTicketAttach(@Body() body: { ticket?: string }, @Req() req: any, @Res() res: Response) {
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });

    const t = await this.identity.consumeLinkTicket(body?.ticket);
    if (!t) return res.set(CORS).status(400).json({ error: 'ticket expired or invalid' });

    const r = await this.identity.linkMethod(userId, t.provider, t.data);
    if (!r.ok) return res.set(CORS).status(409).json({ error: (r as any).reason });
    return res.set(CORS).status(200).json({ ok: true });
  }

  /**
   * Всё-таки завести новый аккаунт. Выход для того, кто потерял доступ к
   * номеру: без него человек оказался бы заперт вне обоих аккаунтов.
   */
  @Post('auth/link/new')
  async linkTicketNewAccount(@Body() body: { ticket?: string }, @Res() res: Response, @Req() req?: Request) {
    const t = await this.identity.consumeLinkTicket(body?.ticket);
    if (!t) return res.set(CORS).status(400).json({ error: 'ticket expired or invalid' });

    const r = await this.identity.resolveOrCreate(t.provider, t.data, { forceNew: true });
    if (r.status !== 'ok') {
      this.logger.error(`link/new: resolveOrCreate вернул ${r.status} при forceNew`);
      return res.set(CORS).status(500).json({ error: 'resolve failed' });
    }
    void this.devices.record(r.userId, req?.headers['user-agent']);
    return res.set(CORS).status(200).json({
      'access-token':  this.jwt.signAccess(r.userId),
      'refresh-token': this.jwt.signRefresh(r.userId),
    });
  }

  @UseGuards(JwtGuard)
  @Get('auth/identities')
  async listMyIdentities(@Req() req: any, @Res() res: Response) {
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });
    const items = await this.identity.listIdentities(userId);
    return res.set(CORS).status(200).json(items);
  }

  @UseGuards(JwtGuard)
  @Post('auth/identities/link/phone')
  async linkPhone(@Body() body: { phone?: string; code?: string }, @Req() req: any, @Res() res: Response) {
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });
    const phone = (body?.phone || '').replace(/\D/g, '');
    const code = body?.code;
    if (!phone || !code) return res.set(CORS).status(400).json({ error: 'missing phone/code' });

    // Та же проверка, что при входе, с тем же лимитом попыток (sms-code.ts).
    //
    // Ошибка КОДА — 400, не 401. Веб (apiClient) и мобилка (ApiClient) на
    // любой 401 считают, что протух access-токен: обновляют его и повторяют
    // запрос с тем же кодом. С 401 каждый неверный ввод съедал две попытки из
    // пяти. Оба клиента разбирают отказ по полю error, не по статусу. 401 здесь
    // — только настоящая проблема авторизации (JwtGuard и строка выше).
    // Вход (check-code) остаётся на 401: его мобилка ждёт по статусу.
    const check = await this.authService.verifySmsCode(phone, code);
    if (check === 'too_many_attempts') return res.set(CORS).status(400).json({ error: 'too many attempts' });
    if (check !== 'ok') return res.set(CORS).status(400).json({ error: 'invalid code' });

    const r = await this.identity.linkMethod(userId, 'phone', { phone });
    if (!r.ok) return res.set(CORS).status(409).json({ error: (r as any).reason });
    return res.set(CORS).status(200).json({ ok: true });
  }

  /**
   * Привязка Telegram к уже авторизованному аккаунту.
   *
   * Зеркало linkPhone. Направление именно такое — привязка, а не слияние:
   * mergeAccounts переносит только строки user_identities, а токены, историю
   * и задачи оставляет на аккаунте, который помечает удалённым. Слить
   * телефонный аккаунт с балансом в свежий telegram-аккаунт означало бы
   * стереть баланс.
   */
  @UseGuards(JwtGuard)
  @Post('auth/identities/link/telegram')
  async linkTelegram(@Body() body: { initData?: string }, @Req() req: any, @Res() res: Response) {
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });

    const verified = verifyInitData(body?.initData || '', process.env.TG_BOT_TOKEN || '');
    if (!verified) return res.set(CORS).status(400).json({ error: 'invalid initData' });

    const r = await this.identity.linkMethod(userId, 'telegram', { sub: String(verified.tgUserId) });
    if (!r.ok) return res.set(CORS).status(409).json({ error: (r as any).reason });

    await this.pg.query(
      `INSERT INTO tg_user_identities (linkeon_user_id, tg_user_id, tg_username, tg_first_name)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (linkeon_user_id) DO UPDATE SET
         tg_user_id = EXCLUDED.tg_user_id,
         tg_username = EXCLUDED.tg_username,
         tg_first_name = EXCLUDED.tg_first_name`,
      [userId, verified.tgUserId, verified.tgUsername, verified.tgFirstName],
    );

    return res.set(CORS).status(200).json({ ok: true });
  }

  @UseGuards(JwtGuard)
  @Post('auth/identities/link/email')
  async linkEmail(@Body() body: { token?: string }, @Req() req: any, @Res() res: Response) {
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });
    const token = body?.token;
    if (!token) return res.set(CORS).status(400).json({ error: 'missing token' });

    const email = await this.email.consumeMagicToken(token);
    if (!email) return res.set(CORS).status(400).json({ error: 'invalid token' });

    const r = await this.identity.linkMethod(userId, 'email', { email });
    if (!r.ok) return res.set(CORS).status(409).json({ error: (r as any).reason });
    return res.set(CORS).status(200).json({ ok: true });
  }

  @UseGuards(JwtGuard)
  @Delete('auth/identities/:id')
  async unlinkIdentity(@Param('id') id: string, @Req() req: any, @Res() res: Response) {
    const userId = req.user?.userId;
    if (!userId) return res.set(CORS).status(401).json({ error: 'unauthorized' });
    const r = await this.identity.unlinkMethod(userId, id);
    if (!r.ok) return res.set(CORS).status(400).json({ error: (r as any).reason });
    return res.set(CORS).status(200).json({ ok: true });
  }

  /** Пускать ли запрос к debug-ручке: флаг, секрет и заголовок X-Debug-Secret. */
  private debugAllowed(req: Request): boolean {
    return isDebugRequestAllowed(req.headers[DEBUG_SECRET_HEADER]);
  }

  /** Отказ debug-ручки неотличим от отсутствия маршрута: наружу не видно, что она есть. */
  private debugNotFound(res: Response) {
    return res.status(404).json({ error: 'Not found' });
  }

  /**
   * Whitelist тестовых телефонов для debug-ручек sms-code и add-tokens.
   * Фиксированный список + pattern для динамических referral-аккаунтов.
   *
   * Дополнительное ограничение поверх секрета X-Debug-Secret (debugAllowed
   * выше): без секрета ручки отвечают 404 для любого номера.
   */
  private isTestPhone(phone: string): boolean {
    // 79656445804 — number Claude uses to authorize its dev/test API calls.
    const FIXED = ['70000000000', '79030169187', '79169403771', '79656445804'];
    if (FIXED.includes(phone)) return true;
    return /^790300\d{5}$/.test(phone);
  }
}
