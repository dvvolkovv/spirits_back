/**
 * Один платёж зачисляется один раз.
 *
 * Зачислить один и тот же платёж могут сразу несколько путей: уведомление
 * провайдера и его повтор, опрос статуса со страницы оплаты, сверка раз в
 * полчаса. Приходят они когда угодно, в том числе одновременно.
 *
 * Подставная база держит одну строку платежа и моделирует ровно то, на чём
 * держится решение: между двумя запросами помещается чужой запрос, а внутри
 * одного оператора — нет. Настоящий Postgres проверяет
 * payment-once.integration.spec.ts.
 */
import { PaymentsService } from './payments.service';

function makePg(opts: { failCredit?: number } = {}) {
  const row: any = { status: 'pending', tokens: '50000', user_id: 'u1', amount: '149.00', package_id: 'starter', provider: 'yookassa', currency: 'RUB' };
  const credits: number[] = [];
  let failures = opts.failCredit ?? 0;
  const query = jest.fn(async (sql: string, params: any[] = []) => {
    await new Promise((r) => setTimeout(r, 0));
    const pays = /UPDATE payments/i.test(sql);
    const adds = /add_user_tokens/i.test(sql);
    if (pays || adds) {
      if (pays && /status <> 'succeeded'/.test(sql) && row.status === 'succeeded') return { rows: [], rowCount: 0 };
      if (adds && failures > 0) {
        failures -= 1;
        throw new Error('база отвалилась'); // оператор откатывается целиком
      }
      if (pays) row.status = 'succeeded';
      if (adds) credits.push(Number(params.find((p) => typeof p === 'number')));
      return { rows: [{}], rowCount: 1 };
    }
    if (/FROM payments WHERE payment_id/i.test(sql)) return { rows: [{ ...row }] };
    if (/count\(\*\)/i.test(sql)) return { rows: [{ n: 0 }] };
    return { rows: [] };
  });
  return { query, row, credits };
}

function makeService(pg: any) {
  const referral = { processPaymentCommission: jest.fn(async () => {}) };
  const events = { track: jest.fn() };
  return { svc: new PaymentsService(pg, referral as any, events as any), referral, events };
}

describe('processSucceededPayment — один платёж, одно зачисление', () => {
  it('три одновременных вызова: токены, комиссия и событие — по одному разу', async () => {
    const pg = makePg();
    const { svc, referral, events } = makeService(pg);
    const res = await Promise.all([1, 2, 3].map(() => svc.processSucceededPayment('p1', 'u1')));
    expect(pg.credits).toEqual([50000]);
    expect(res.filter(Boolean)).toHaveLength(1);
    expect(referral.processPaymentCommission).toHaveBeenCalledTimes(1);
    expect(events.track.mock.calls.filter(([e]: any) => e === 'payment_success')).toHaveLength(1);
  });

  it('повтор после зачисления ничего не делает', async () => {
    const pg = makePg();
    const { svc } = makeService(pg);
    await expect(svc.processSucceededPayment('p1', 'u1')).resolves.toBe(true);
    await expect(svc.processSucceededPayment('p1', 'u1')).resolves.toBe(false);
    expect(pg.credits).toEqual([50000]);
  });

  it('начисление упало — платёж не помечен оплаченным, повтор доводит дело до конца', async () => {
    const pg = makePg({ failCredit: 1 });
    const { svc, referral } = makeService(pg);
    await expect(svc.processSucceededPayment('p1', 'u1')).rejects.toThrow('база отвалилась');
    expect(pg.row.status).toBe('pending');
    expect(referral.processPaymentCommission).not.toHaveBeenCalled();
    await expect(svc.processSucceededPayment('p1', 'u1')).resolves.toBe(true);
    expect(pg.credits).toEqual([50000]);
  });

  it('платежа нет в базе — не зачисляет', async () => {
    const pg = makePg();
    pg.query.mockImplementation(async () => ({ rows: [] }) as any);
    const { svc, referral, events } = makeService(pg);
    await expect(svc.processSucceededPayment('нет', 'u1')).resolves.toBe(false);
    expect(pg.query.mock.calls.some(([sql]: any) => /add_user_tokens/.test(sql))).toBe(false);
    expect(referral.processPaymentCommission).not.toHaveBeenCalled();
    expect(events.track).not.toHaveBeenCalled();
  });
});
