/**
 * Уведомление ЮKassa — только повод спросить саму ЮKassa.
 *
 * Ручку зовёт внешний сервис, Bearer у него нет, поэтому статус и владельца
 * берём из ответа самой ЮKassa, а не из тела запроса.
 */
jest.mock('axios');

import axios from 'axios';
import { PaymentsService } from './payments.service';

const mockedGet = axios.get as jest.Mock;
const ID = '11111111-000f-5001-8000-000000000001';

function makeService(row: { user_id: string } | null = { user_id: 'owner' }) {
  const pg = {
    query: jest.fn(async (sql: string) => (/SELECT user_id FROM payments/.test(sql) ? { rows: row ? [row] : [] } : { rows: [] })),
  };
  const svc = new PaymentsService(pg as any, null as any, undefined);
  const credit = jest.spyOn(svc, 'processSucceededPayment').mockResolvedValue(undefined as any);
  return { svc, credit };
}

const note = (id: any = ID, userId = 'stranger') => ({
  event: 'payment.succeeded',
  object: { id, status: 'succeeded', paid: true, metadata: { userId } },
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.YOOKASSA_SHOP_ID = '1';
  process.env.YOOKASSA_SECRET_KEY = 'k';
});

describe('handleNotification: верим ЮKassa, а не телу запроса', () => {
  it('платёж подтверждён — зачисляет владельцу из ЮKassa, а не из тела', async () => {
    mockedGet.mockResolvedValue({ status: 200, data: { status: 'succeeded', metadata: { userId: 'owner' } } });
    const { svc, credit } = makeService();
    await expect(svc.handleNotification(note())).resolves.toEqual({ ok: true });
    expect(mockedGet.mock.calls[0][0]).toBe(`https://api.yookassa.ru/v3/payments/${ID}`);
    expect(credit).toHaveBeenCalledTimes(1);
    expect(credit).toHaveBeenCalledWith(ID, 'owner');
  });

  it('в ЮKassa нет владельца в метаданных — берёт его из нашей записи', async () => {
    mockedGet.mockResolvedValue({ status: 200, data: { status: 'succeeded' } });
    const { svc, credit } = makeService({ user_id: 'from-db' });
    await svc.handleNotification(note());
    expect(credit).toHaveBeenCalledWith(ID, 'from-db');
  });

  it.each(['pending', 'waiting_for_capture', 'canceled'])('в ЮKassa платёж %s — не зачисляет', async (status) => {
    mockedGet.mockResolvedValue({ status: 200, data: { status } });
    const { svc, credit } = makeService();
    await expect(svc.handleNotification(note())).resolves.toEqual({ ok: true });
    expect(credit).not.toHaveBeenCalled();
  });

  it('ЮKassa такого платежа не знает — не зачисляет и не просит повтора', async () => {
    mockedGet.mockResolvedValue({ status: 404, data: {} });
    const { svc, credit } = makeService();
    await expect(svc.handleNotification(note())).resolves.toEqual({ ok: true });
    expect(credit).not.toHaveBeenCalled();
  });

  it('ЮKassa недоступна — 503: она повторит уведомление, а не потеряет оплату', async () => {
    mockedGet.mockResolvedValue({ status: 500, data: {} });
    const { svc, credit } = makeService();
    await expect(svc.handleNotification(note())).rejects.toMatchObject({ status: 503 });
    mockedGet.mockRejectedValue(new Error('timeout'));
    await expect(svc.handleNotification(note())).rejects.toMatchObject({ status: 503 });
    expect(credit).not.toHaveBeenCalled();
  });

  it.each(['test', '', '../refunds', `${ID}/capture`, { a: 1 }, null])('чужой формат id (%p) — в ЮKassa не ходит', async (id) => {
    const { svc, credit } = makeService();
    await expect(svc.handleNotification(note(id))).resolves.toEqual({ ok: true });
    expect(mockedGet).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
  });

  it('платежа нет в нашей базе — в ЮKassa не ходит', async () => {
    const { svc, credit } = makeService(null);
    await svc.handleNotification(note());
    expect(mockedGet).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
  });

  it('другое событие или пустое тело — молча ok', async () => {
    const { svc, credit } = makeService();
    await expect(svc.handleNotification({ event: 'payment.canceled', object: { id: ID } })).resolves.toEqual({ ok: true });
    await expect(svc.handleNotification(undefined)).resolves.toEqual({ ok: true });
    expect(credit).not.toHaveBeenCalled();
  });
});
