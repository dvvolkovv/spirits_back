import { AuthController } from './auth.controller';
import { JwtService } from '../common/services/jwt.service';

/**
 * POST /webhook/auth/email/verify-code — код из письма вводят в той же
 * вкладке, где запрашивали вход. Ответ — как у ссылки для XHR: токены, либо
 * 409 link_required (почта указана в анкете другого аккаунта), либо отказ.
 */
process.env.JWT_SECRET = 'email-verify-code-spec-secret';
const jwt = new JwtService();
const UA = 'Mozilla/5.0 (spec)';

function mockRes() {
  const res: any = {};
  res.set = jest.fn(() => res);
  res.status = jest.fn((c: number) => { res._status = c; return res; });
  res.json = jest.fn((b: any) => { res._body = b; return res; });
  return res;
}

function makeCtrl(check: 'ok' | 'invalid' | 'too_many_attempts' = 'ok', resolved: any = { status: 'ok', userId: 'u-1', isNew: true }) {
  const email = { verifyLoginCode: jest.fn().mockResolvedValue(check) };
  const identity = {
    resolveOrCreate: jest.fn().mockResolvedValue(resolved),
    issueLinkTicket: jest.fn().mockResolvedValue('ticket-1'),
  };
  const devices = { record: jest.fn().mockResolvedValue(undefined) };
  const ctrl = new AuthController(
    {} as any, email as any, identity as any, jwt, {} as any,
    {} as any, {} as any, {} as any, devices as any, {} as any,
  );
  return { ctrl, email, identity, devices };
}

const req = { headers: { 'user-agent': UA } } as any;

describe('POST /webhook/auth/email/verify-code', () => {
  it('верный код — токены, вход по почте, устройство записано', async () => {
    const { ctrl, email, identity, devices } = makeCtrl();
    const res = mockRes();
    await ctrl.emailVerifyCode({ email: ' A@Example.com ', code: '012345' }, req, res);
    expect(email.verifyLoginCode).toHaveBeenCalledWith('a@example.com', '012345');
    expect(identity.resolveOrCreate).toHaveBeenCalledWith('email', { email: 'a@example.com' });
    expect(res._status).toBe(200);
    expect(jwt.verifyAccess(res._body['access-token']).userId).toBe('u-1');
    expect(res._body['refresh-token']).toEqual(expect.any(String));
    // Как у SMS: фронт по нему фиксирует регистрацию в VK-пикселе.
    expect(res._body['is-new-user']).toBe(true);
    expect(devices.record).toHaveBeenCalledWith('u-1', UA);
  });

  it('неверный код — 401 invalid_code, аккаунт не трогается', async () => {
    const { ctrl, identity } = makeCtrl('invalid');
    const res = mockRes();
    await ctrl.emailVerifyCode({ email: 'a@example.com', code: '999999' }, req, res);
    expect(res._status).toBe(401);
    expect(res._body).toEqual({ error: 'invalid_code' });
    expect(identity.resolveOrCreate).not.toHaveBeenCalled();
  });

  it('попытки кончились — 401 too_many_attempts', async () => {
    const { ctrl } = makeCtrl('too_many_attempts');
    const res = mockRes();
    await ctrl.emailVerifyCode({ email: 'a@example.com', code: '999999' }, req, res);
    expect(res._status).toBe(401);
    expect(res._body).toEqual({ error: 'too_many_attempts' });
  });

  it('почта в анкете другого аккаунта — 409 link_required с билетом, как у ссылки', async () => {
    const { ctrl } = makeCtrl('ok', { status: 'link_required', candidateUserId: 'u-2', phoneHint: '+7 900 ***-**-00' });
    const res = mockRes();
    await ctrl.emailVerifyCode({ email: 'a@example.com', code: '012345' }, req, res);
    expect(res._status).toBe(409);
    expect(res._body).toEqual({ error: 'link_required', phoneHint: '+7 900 ***-**-00', linkTicket: 'ticket-1' });
  });

  it.each([
    [{ email: '', code: '012345' }],
    [{ email: 'not-an-email', code: '012345' }],
    [{ email: 'a@example.com', code: '12345' }],
    [{ email: 'a@example.com', code: 'abcdef' }],
    [{}],
  ])('кривой ввод %j — 400, код не сверяется', async (body) => {
    const { ctrl, email } = makeCtrl();
    const res = mockRes();
    await ctrl.emailVerifyCode(body as any, req, res);
    expect(res._status).toBe(400);
    expect(email.verifyLoginCode).not.toHaveBeenCalled();
  });
});

describe('POST /webhook/auth/email/request — код уходит в письме вместе со ссылкой', () => {
  it('код сохраняется и передаётся в письмо', async () => {
    const email = {
      isTempmail: jest.fn(() => false),
      takeSendQuota: jest.fn().mockResolvedValue({ kind: 'ok' }),
      generateMagicToken: jest.fn().mockResolvedValue('tok'),
      generateLoginCode: jest.fn().mockResolvedValue('012345'),
      sendMagicLink: jest.fn().mockResolvedValue(undefined),
    };
    const ctrl = new AuthController(
      {} as any, email as any, {} as any, jwt, {} as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    const res = mockRes();
    await ctrl.emailRequest({ email: 'a@example.com' }, res);
    expect(email.generateLoginCode).toHaveBeenCalledWith('a@example.com');
    expect(email.sendMagicLink).toHaveBeenCalledWith('a@example.com', 'tok', '012345');
    expect(res._status).toBe(200);
  });
});
