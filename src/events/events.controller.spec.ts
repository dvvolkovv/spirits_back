// src/events/events.controller.spec.ts
import { EventsController } from './events.controller';
import { GUEST_SERVER_EVENTS } from '../guest-trial/guest-trial.types';

function makeRes() {
  const res: any = {
    statusCode: 0,
    body: undefined,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
    end() { this.ended = true; return this; },
  };
  return res;
}

function harness() {
  const events = { track: jest.fn() };
  const c = new EventsController(events as any);
  return { c, events };
}

/**
 * Ревью A10: открытая (без JWT) events/track принимала любое имя. Подделанный
 * guest_trial_answer с мусорным cost_usd рушит status() админки на дни вперёд
 * (::numeric кидает исключение на нечисловых значениях), а guest_trial_error
 * с произвольным reason заводит фальшивый ключ статистики — цифры воронки
 * пробы подделываются кем угодно с доступом к сети.
 */
describe('events/track: серверные имена пробы не подделать', () => {
  it.each(GUEST_SERVER_EVENTS)('%s — молча отбрасывается (204, EventsService.track не вызван)', async (name) => {
    const h = harness();
    const res = makeRes();
    await h.c.track({ name, props: { cost_usd: 'x' } } as any, { headers: {} } as any, res);
    expect(res.statusCode).toBe(204);
    expect(h.events.track).not.toHaveBeenCalled();
  });

  it('клиентские guest_trial_view/guest_trial_wall идут как раньше', async () => {
    const h = harness();
    for (const name of ['guest_trial_view', 'guest_trial_wall']) {
      const res = makeRes();
      // eslint-disable-next-line no-await-in-loop
      await h.c.track({ name } as any, { headers: {} } as any, res);
      expect(res.statusCode).toBe(204);
    }
    expect(h.events.track).toHaveBeenCalledTimes(2);
  });

  it('обычное (не гостевое) имя — пишется как раньше', async () => {
    const h = harness();
    const res = makeRes();
    await h.c.track({ name: 'landing_view' } as any, { headers: {} } as any, res);
    expect(h.events.track).toHaveBeenCalledWith('landing_view', expect.objectContaining({ props: {} }));
    expect(res.statusCode).toBe(204);
  });

  it('без имени — 400, как и раньше', async () => {
    const h = harness();
    const res = makeRes();
    await h.c.track({} as any, { headers: {} } as any, res);
    expect(res.statusCode).toBe(400);
    expect(h.events.track).not.toHaveBeenCalled();
  });
});

/**
 * Номер с «+» и без — разные user_id для одного человека. Фронтовые события
 * (app_open и др.) шли с user.phone, который в одних путях входа хранится
 * как «+7…», а серверные (otp_verified, signup_completed) — как «7…». 20.12.2026
 * история новичка 79137566412 в events развалилась надвое: запрос по
 * user_id без плюса не видел его app_open, и вошедший выглядел не заходившим.
 */
describe('events/track: user_id телефона — без «+»', () => {
  it('«+79137566412» пишется как «79137566412»', async () => {
    const h = harness();
    await h.c.track({ name: 'app_open', userId: '+79137566412' } as any, { headers: {} } as any, makeRes());
    expect(h.events.track).toHaveBeenCalledWith('app_open', expect.objectContaining({ userId: '79137566412' }));
  });

  it('без плюса — как есть', async () => {
    const h = harness();
    await h.c.track({ name: 'app_open', userId: '79137566412' } as any, { headers: {} } as any, makeRes());
    expect(h.events.track).toHaveBeenCalledWith('app_open', expect.objectContaining({ userId: '79137566412' }));
  });

  it('UUID аккаунта по почте — не трогается', async () => {
    const h = harness();
    const uuid = '60b1126c-fcca-450e-ad67-e98ea4f43155';
    await h.c.track({ name: 'app_open', userId: uuid } as any, { headers: {} } as any, makeRes());
    expect(h.events.track).toHaveBeenCalledWith('app_open', expect.objectContaining({ userId: uuid }));
  });

  it('«+» не перед цифрами — не трогается', async () => {
    const h = harness();
    await h.c.track({ name: 'app_open', userId: '+abc' } as any, { headers: {} } as any, makeRes());
    expect(h.events.track).toHaveBeenCalledWith('app_open', expect.objectContaining({ userId: '+abc' }));
  });
});
