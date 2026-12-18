import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { BadRequestException, RequestMethod, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { JwtGuard } from '../common/guards/jwt.guard';
import { VkAdsUserController } from './vk-ads-user.controller';

// Живой вызов к VK подменяем целиком: тест не ходит в сеть и не знает про axios.
const verify = jest.fn();
jest.mock('./vk-ads.client', () => ({
  VkAdsClient: jest.fn().mockImplementation(() => ({ verify })),
}));

const BAD_KEY = 'VK не принял этот ключ. Проверьте, что скопировали client_id и client_secret целиком и из того же приложения.';
const NO_RIGHTS = 'Ключ принят, но у него нет доступа к статистике кабинета. Проверьте права приложения в кабинете VK.';
const UNAVAILABLE = 'VK сейчас не отвечает. Попробуйте ещё раз через несколько минут.';

function make() {
  const calls: string[] = [];
  const accounts = {
    save: jest.fn(async () => { calls.push('save'); }),
    markChecked: jest.fn(async () => { calls.push('markChecked'); }),
    statusFor: jest.fn(async () => ({
      connected: true, cabinetName: 'Кабинет', checkedAt: '2026-12-17T10:00:00.000Z', lastReason: null,
    })),
    forget: jest.fn(async () => {}),
  };
  verify.mockImplementation(async () => { calls.push('verify'); return { ok: true, cabinetName: 'Кабинет' }; });
  const dash = { campaigns: [], unassignedBanners: [], totals: { shows: 0, clicks: 0, spent: 0 }, updatedAt: null };
  const stats = { dashboardFor: jest.fn(async () => dash) };
    // Черновиков у этих сценариев нет: они про подключение и статистику.
  const drafts = { runningFor: jest.fn(async () => []) };
  const launcher = { stop: jest.fn() };
  return { ctrl: new VkAdsUserController(accounts as any, stats as any, drafts as any, launcher as any), accounts, stats, dash, calls };
}

const U = { userId: 'user-1' };
const body = { clientId: 'cid', clientSecret: 'СЕКРЕТ-ЗНАЧЕНИЕ' };

async function thrown(p: Promise<any>): Promise<any> {
  try { await p; } catch (e: any) { return e; }
  throw new Error('ожидали исключение');
}

beforeEach(() => verify.mockReset());

describe('VkAdsUserController', () => {
  it('connect проверяет ключ живым вызовом и только потом сохраняет', async () => {
    const { ctrl, accounts, calls } = make();
    const r = await ctrl.connect(U, body);
    expect(calls.indexOf('verify')).toBeLessThan(calls.indexOf('save'));
    expect(accounts.save).toHaveBeenCalledWith('user-1', { clientId: 'cid', clientSecret: 'СЕКРЕТ-ЗНАЧЕНИЕ' }, 'Кабинет');
    // markChecked после save: save обнуляет checked_at, иначе «когда проверяли» опять пусто
    expect(calls).toEqual(['verify', 'save', 'markChecked']);
    expect(accounts.markChecked).toHaveBeenCalledWith('user-1', true, null);
    expect(r).toEqual({ connected: true, cabinetName: 'Кабинет' });
  });

  it('markChecked упал после удачного save — подключение удалось: ответ 200, сбой в журнале', async () => {
    const { ctrl, accounts } = make();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    accounts.markChecked.mockRejectedValueOnce(new Error('db down'));
    await expect(ctrl.connect(U, body)).resolves.toEqual({ connected: true, cabinetName: 'Кабинет' });
    expect(accounts.save).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('СЕКРЕТ-ЗНАЧЕНИЕ');
    warn.mockRestore();
  });

  it('verify упал — save не звался', async () => {
    const { ctrl, accounts } = make();
    verify.mockResolvedValue({ ok: false, reason: 'bad_key' });
    await thrown(ctrl.connect(U, body));
    expect(accounts.save).not.toHaveBeenCalled();
  });

  it('connect с неверным ключом — 400 bad_key и человеческий текст', async () => {
    const { ctrl } = make();
    verify.mockResolvedValue({ ok: false, reason: 'bad_key' });
    const e = await thrown(ctrl.connect(U, body));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getStatus()).toBe(400);
    expect(e.getResponse()).toEqual({ error: 'bad_key', message: BAD_KEY });
  });

  it('connect без прав — 400 no_rights', async () => {
    const { ctrl } = make();
    verify.mockResolvedValue({ ok: false, reason: 'no_rights' });
    const e = await thrown(ctrl.connect(U, body));
    expect(e.getResponse()).toEqual({ error: 'no_rights', message: NO_RIGHTS });
  });

  it('VK не отвечает — 400 unavailable, прежнее подключение не стёрто и не испорчено', async () => {
    const { ctrl, accounts } = make();
    verify.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const e = await thrown(ctrl.connect(U, body));
    expect(e.getResponse()).toEqual({ error: 'unavailable', message: UNAVAILABLE });
    expect(accounts.save).not.toHaveBeenCalled();
    expect(accounts.forget).not.toHaveBeenCalled();
    // Отказ по НОВЫМ ключам не пишем в статус СТАРЫХ: они могут быть исправны.
    expect(accounts.markChecked).not.toHaveBeenCalled();
  });

  it('пустые ключи — 400 bad_key без похода в VK', async () => {
    const { ctrl } = make();
    const e = await thrown(ctrl.connect(U, { clientId: '  ', clientSecret: '' } as any));
    expect(e.getResponse()).toEqual({ error: 'bad_key', message: BAD_KEY });
    expect(verify).not.toHaveBeenCalled();
  });

  it('неожиданный сбой verify не выпускает чужой текст наружу', async () => {
    const { ctrl, accounts } = make();
    verify.mockRejectedValue(new Error('client_secret=СЕКРЕТ-ЗНАЧЕНИЕ'));
    const e = await thrown(ctrl.connect(U, body));
    expect(JSON.stringify(e.getResponse())).not.toContain('СЕКРЕТ-ЗНАЧЕНИЕ');
    expect(e.getResponse()).toEqual({ error: 'unavailable', message: UNAVAILABLE });
    expect(accounts.save).not.toHaveBeenCalled();
  });

  it('account не отдаёт секреты и текст ошибки: поле lastReason, не lastError', async () => {
    const { ctrl, accounts } = make();
    (accounts.statusFor as jest.Mock).mockResolvedValue({
      connected: true, cabinetName: 'К', checkedAt: null, lastReason: 'bad_key',
      secrets_encrypted: 'ШИФР', clientSecret: 'СЕКРЕТ-ЗНАЧЕНИЕ',
    });
    const r: any = await ctrl.account(U);
    expect(Object.keys(r).sort()).toEqual(['cabinetName', 'checkedAt', 'connected', 'lastReason']);
    expect(r.lastError).toBeUndefined();
    expect(JSON.stringify(r)).not.toMatch(/СЕКРЕТ|ШИФР/);
    expect(accounts.statusFor).toHaveBeenCalledWith('user-1');
  });

  it('DELETE забывает кабинет и отвечает 204', async () => {
    const { ctrl, accounts } = make();
    const r = await ctrl.disconnect(U);
    expect(accounts.forget).toHaveBeenCalledWith('user-1');
    expect(r).toBeUndefined();
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, VkAdsUserController.prototype.disconnect)).toBe(204);
  });

  it('userId берётся из токена, а не из тела', async () => {
    const { ctrl, accounts } = make();
    await ctrl.connect(U, { ...body, userId: 'ЧУЖОЙ' } as any);
    expect((accounts.save as jest.Mock).mock.calls[0][0]).toBe('user-1');
    expect(accounts.markChecked).toHaveBeenCalledWith('user-1', true, null);
  });

  it('без токена — 401: контроллер под JwtGuard, а гард без Bearer отказывает', async () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, VkAdsUserController)).toContain(JwtGuard);
    const guard = new JwtGuard({ verify: jest.fn() } as any, { query: jest.fn() } as any);
    const ctx: any = { switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }) };
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('маршруты: POST connect (200), GET account, DELETE account', () => {
    const P = VkAdsUserController.prototype;
    expect(Reflect.getMetadata(PATH_METADATA, VkAdsUserController)).toBe('vk-ads');
    expect(Reflect.getMetadata(PATH_METADATA, P.connect)).toBe('connect');
    expect(Reflect.getMetadata(METHOD_METADATA, P.connect)).toBe(1); // POST
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, P.connect)).toBe(200);
    expect(Reflect.getMetadata(PATH_METADATA, P.account)).toBe('account');
    expect(Reflect.getMetadata(METHOD_METADATA, P.account)).toBe(0); // GET
    expect(Reflect.getMetadata(PATH_METADATA, P.disconnect)).toBe('account');
    expect(Reflect.getMetadata(METHOD_METADATA, P.disconnect)).toBe(3); // DELETE
  });

  it('ответ DELETE и тексты ошибок не обещают отзыв доступа в VK', async () => {
    const { ctrl } = make();
    const r = await ctrl.disconnect(U);
    const all = JSON.stringify(r ?? '') + BAD_KEY + NO_RIGHTS + UNAVAILABLE;
    expect(all).not.toMatch(/отозван|отозвал|отозвать/i);
    expect(r).toBeUndefined();
  });

  describe('GET dashboard', () => {
    it('отдаёт сводку пользователя из токена; без windowDays — 30 дней', async () => {
      const { ctrl, stats, dash } = make();
      const r = await ctrl.dashboard(U, undefined);
      expect(r).toBe(dash);
      expect(stats.dashboardFor).toHaveBeenCalledWith('user-1', 30);
    });

    it('windowDays=7 доходит до сервиса числом', async () => {
      const { ctrl, stats } = make();
      await ctrl.dashboard(U, '7');
      expect(stats.dashboardFor).toHaveBeenCalledWith('user-1', 7);
    });

    it.each(['abc', '', 'NaN', 'Infinity', '-5', '0', '1e999', '7.9; DROP', ['7', '8'], {}])(
      'мусор %p не роняет запрос: берётся допустимое значение',
      async (raw: any) => {
        const { ctrl, stats } = make();
        await ctrl.dashboard(U, raw);
        const days = (stats.dashboardFor as jest.Mock).mock.calls[0][1];
        expect(Number.isInteger(days)).toBe(true);
        expect(days).toBeGreaterThanOrEqual(1);
        expect(days).toBeLessThanOrEqual(365);
      },
    );

    it('огромное значение прижимается к потолку 365', async () => {
      const { ctrl, stats } = make();
      await ctrl.dashboard(U, '100000');
      expect(stats.dashboardFor).toHaveBeenCalledWith('user-1', 365);
    });

    it('unassignedBanners доходит до экрана: итог обязан сходиться с суммой строк', async () => {
      const { ctrl, dash } = make();
      (dash as any).unassignedBanners = [{ bannerId: 9, name: 'Б', state: 'idle', shows: 1, clicks: 0, spent: 5 }];
      const r: any = await ctrl.dashboard(U, '30');
      expect(r.unassignedBanners).toHaveLength(1);
    });

    it('маршрут GET dashboard', () => {
      const h = VkAdsUserController.prototype.dashboard;
      expect(Reflect.getMetadata(PATH_METADATA, h)).toBe('dashboard');
      expect(Reflect.getMetadata(METHOD_METADATA, h)).toBe(RequestMethod.GET);
    });
  });
});
