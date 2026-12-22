import { AuthController } from './auth.controller';
import { JwtService } from '../common/services/jwt.service';

/**
 * Устройство пишется при каждом входе, а не только по SMS.
 *
 * user_devices — единственный источник «Последнего захода» в админке. Запись
 * стояла в двух местах: вход по SMS и продление токена. Вход по ссылке из
 * письма, через Google, Яндекс и Apple устройство не записывал: 22.12.2026
 * у двух из восьми почтовых регистраций за 60 дней не было ни одной строки
 * в user_devices, и в админке они выглядели не заходившими.
 */
process.env.JWT_SECRET = 'device-on-login-spec-secret';
const jwt = new JwtService();
const UA = 'Mozilla/5.0 (spec)';

function mockRes() {
  const res: any = {};
  res.set = jest.fn(() => res);
  res.status = jest.fn((c: number) => { res._status = c; return res; });
  res.json = jest.fn((b: any) => { res._body = b; return res; });
  res.type = jest.fn(() => res);
  res.send = jest.fn((b: any) => { res._body = b; return res; });
  res.redirect = jest.fn(() => res);
  return res;
}

function makeCtrl(provider: 'google' | 'yandex' = 'google') {
  const email = { consumeMagicToken: jest.fn().mockResolvedValue('a@example.com') };
  const identity = {
    resolveOrCreate: jest.fn().mockResolvedValue({ status: 'ok', userId: 'u-1', isNew: false }),
    consumeLinkTicket: jest.fn().mockResolvedValue({ provider: 'email', data: { email: 'a@example.com' } }),
  };
  const redis = {
    get: jest.fn().mockResolvedValue(JSON.stringify({ provider, intent: 'login' })),
    del: jest.fn().mockResolvedValue(undefined),
  };
  const userinfo = { sub: 'sub-1', email: 'a@example.com', emailVerified: true };
  const google = { exchangeCodeForUserinfo: jest.fn().mockResolvedValue(userinfo) };
  const yandex = { exchangeCodeForUserinfo: jest.fn().mockResolvedValue(userinfo) };
  const apple = { verifyIdentityToken: jest.fn().mockResolvedValue(userinfo) };
  const devices = { record: jest.fn().mockResolvedValue(undefined) };
  const ctrl = new AuthController(
    {} as any, email as any, identity as any, jwt, redis as any,
    google as any, yandex as any, apple as any, devices as any, {} as any,
  );
  return { ctrl, devices };
}

const req = (extra: Record<string, string> = {}) => ({ headers: { 'user-agent': UA, ...extra } });

describe('вход любым способом записывает устройство', () => {
  it('ссылка из письма', async () => {
    const { ctrl, devices } = makeCtrl();
    await ctrl.emailConfirm('tok', req({ accept: 'text/html' }) as any, mockRes());
    expect(devices.record).toHaveBeenCalledWith('u-1', UA);
  });

  it('Google', async () => {
    const { ctrl, devices } = makeCtrl('google');
    const res = mockRes();
    await ctrl.oauthGoogle({ code: 'c', state: 's' }, res, req() as any);
    expect(res._status).toBe(200);
    expect(devices.record).toHaveBeenCalledWith('u-1', UA);
  });

  it('Яндекс', async () => {
    const { ctrl, devices } = makeCtrl('yandex');
    const res = mockRes();
    await ctrl.oauthYandex({ code: 'c', state: 's' }, res, req() as any);
    expect(res._status).toBe(200);
    expect(devices.record).toHaveBeenCalledWith('u-1', UA);
  });

  it('Apple', async () => {
    const { ctrl, devices } = makeCtrl();
    const res = mockRes();
    await ctrl.appleNative({ identityToken: 'apple-token' }, req(), res);
    expect(res._status).toBe(200);
    expect(devices.record).toHaveBeenCalledWith('u-1', UA);
  });

  it('«Завести новый аккаунт» по билету привязки', async () => {
    const { ctrl, devices } = makeCtrl();
    const res = mockRes();
    await ctrl.linkTicketNewAccount({ ticket: 't' }, res, req() as any);
    expect(res._status).toBe(200);
    expect(devices.record).toHaveBeenCalledWith('u-1', UA);
  });

  it('старые вызовы без req (тесты, внутренние) не падают', async () => {
    const { ctrl } = makeCtrl('google');
    const res = mockRes();
    await ctrl.oauthGoogle({ code: 'c', state: 's' }, res);
    expect(res._status).toBe(200);
  });
});
