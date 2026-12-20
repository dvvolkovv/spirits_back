import { AuthController } from './auth.controller';

/**
 * GET /webhook/auth/email/confirm — ссылка входа из письма. Живёт 10 минут
 * (MAGIC_LINK_TTL_SECONDS) и срабатывает один раз.
 *
 * 18.12.2026 человек открыл письмо через час и дважды получил голую страницу
 * «Ссылка устарела» — без кнопки, без пути обратно. Вошёл в итоге по SMS,
 * но мог и уйти. Просроченную ссылку из браузера уводим на страницу кабинета
 * /auth/email/confirm (переведена на все языки, с кнопкой входа).
 */

function mockRes() {
  const res: any = { _status: 0, _body: null, _redirect: null, _redirectStatus: 0 };
  res.status = (s: number) => { res._status = s; return res; };
  res.json = (b: any) => { res._body = b; return res; };
  res.set = () => res;
  res.type = () => res;
  res.send = (b: any) => { res._body = b; return res; };
  res.redirect = (a: any, b?: any) => {
    if (typeof a === 'number') { res._redirectStatus = a; res._redirect = b; } else { res._redirectStatus = 302; res._redirect = a; }
    return res;
  };
  return res;
}

function makeController(consumed: string | null) {
  const email = { consumeMagicToken: jest.fn().mockResolvedValue(consumed) };
  const identity = { resolveOrCreate: jest.fn() };
  const ctrl = Object.create(AuthController.prototype) as any;
  ctrl.email = email;
  ctrl.identity = identity;
  ctrl.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { ctrl, email, identity };
}

const browser = { headers: { accept: 'text/html,application/xhtml+xml' } };
const xhr = { headers: { accept: 'application/json' } };

describe('GET /webhook/auth/email/confirm — просроченная ссылка', () => {
  it('из браузера — редирект на страницу кабинета с кнопкой входа', async () => {
    const { ctrl, identity } = makeController(null);
    const res = mockRes();

    await ctrl.emailConfirm('stale', browser, res);

    expect(identity.resolveOrCreate).not.toHaveBeenCalled();
    expect(res._redirectStatus).toBe(302);
    // Относительный адрес: тот же хост, что у ссылки, — и на test, и на проде.
    expect(res._redirect).toBe('/auth/email/confirm?expired=1');
  });

  it('пустой токен из браузера — туда же', async () => {
    const { ctrl } = makeController(null);
    const res = mockRes();

    await ctrl.emailConfirm('', browser, res);

    expect(res._redirect).toBe('/auth/email/confirm?expired=1');
  });

  it('XHR — 400 с кодом в JSON, без редиректа', async () => {
    const { ctrl } = makeController(null);
    const res = mockRes();

    await ctrl.emailConfirm('stale', xhr, res);

    expect(res._redirect).toBeNull();
    expect(res._status).toBe(400);
    expect(res._body).toEqual({ error: 'link_expired' });
  });
});
