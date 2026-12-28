import { Pool } from 'pg';
import { CalendarService } from './calendar.service';

/**
 * Предложение календаря против живого Postgres: «первый и только первый» решает
 * база — два нажатия с двух устройств и два одинаковых вызова инструмента идут
 * разными соединениями. База — PROVISIONING_PG_URL, своя схема на процесс.
 */
const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `calendar_proposals_${process.pid}`;

maybe('предложение календаря против живого Postgres', () => {
  jest.setTimeout(30_000);
  let admin: Pool;
  let pool: Pool;
  let svc: CalendarService;
  const EVENT = { title: 'Созвон', datetime: '2026-07-20T15:00:00', durationMin: 60 };

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 6, options: `-c search_path=${SCHEMA}` });
    svc = new CalendarService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any, {} as any, {} as any, {} as any);
    await svc.ensureTable();
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('два нажатия разом — принял один; правки легли в событие', async () => {
    const id = await svc.saveProposal('u', EVENT, true, []);
    const r = await Promise.all([
      svc.setProposalStatus('u', id, 'accepted', { datetime: '2026-07-21T10:00:00', kind: 'task' }),
      svc.setProposalStatus('u', id, 'accepted', { datetime: '2026-07-21T10:00:00', kind: 'task' }),
    ]);
    expect(r.filter(Boolean)).toHaveLength(1);
    await expect(svc.getProposal('u', id)).resolves.toMatchObject({
      status: 'accepted', kind: 'task', event: { ...EVENT, datetime: '2026-07-21T10:00:00' },
    });
  });

  it('дату перенесли — прежний набор из одной даты и повтор её не перебивают', async () => {
    const dates = ['2026-07-20T15:00:00'];
    const recurrence = { freq: 'weekly' as const, byDay: ['MO' as const], count: 1 };
    for (const extra of [{ dates, datetime: undefined }, { recurrence }]) {
      const id = await svc.saveProposal('u5', { ...EVENT, ...extra } as any, true, []);
      await svc.setProposalStatus('u5', id, 'accepted', { datetime: '2026-07-22T10:00:00' });
      const p = await svc.getProposal('u5', id);
      expect(p).toMatchObject({ occurrenceCount: 1, firstAt: '2026-07-22T10:00:00' });
    }
    // Дело «пить воду каждый день» без времени: карточка шлёт null — повтор обязан остаться.
    const daily = { freq: 'daily' as const, interval: 1 };
    for (const datetime of [null, '2026-07-22T10:00:00']) {
      const id = await svc.saveProposal('u5', { title: `Вода ${datetime}`, recurrence: daily } as any, true, [], 'task');
      await svc.setProposalStatus('u5', id, 'accepted', { datetime });
      expect((await svc.getProposal('u5', id))!.event).toMatchObject({ recurrence: daily, datetime });
      // Запись упала, человек нажал «Повторить»: время в базе уже есть, повтор — всё ещё настоящий.
      await svc.revertProposalToPending('u5', id);
      await svc.setProposalStatus('u5', id, 'accepted', { datetime });
      expect((await svc.getProposal('u5', id))!.event).toMatchObject({ recurrence: daily, datetime });
    }
    // Дату не трогали (серия) — набор на месте.
    const id = await svc.saveProposal('u5', { ...EVENT, dates: [...dates, '2026-07-21T15:00:00'] }, true, []);
    await svc.setProposalStatus('u5', id, 'accepted', { kind: 'event' });
    expect((await svc.getProposal('u5', id))!.occurrenceCount).toBe(2);
  });

  it('правок нет — событие и тип прежние; чужой принять не может', async () => {
    const id = await svc.saveProposal('u2', EVENT, true, []);
    expect(await svc.setProposalStatus('чужой', id, 'accepted')).toBe(false);
    expect(await svc.setProposalStatus('u2', id, 'accepted')).toBe(true);
    await expect(svc.getProposal('u2', id)).resolves.toMatchObject({ status: 'accepted', kind: 'event', event: EVENT });
  });

  it('инструмент вызван дважды разом — предложение одно; через время — новое', async () => {
    const ids = await Promise.all([1, 2, 3].map(() => svc.saveProposal('u3', EVENT, true, [])));
    expect(new Set(ids).size).toBe(1);
    await pool.query(`UPDATE calendar_proposals SET created_at = now() - interval '1 minute', id = gen_random_uuid() WHERE user_id = 'u3'`);
    const again = await svc.saveProposal('u3', EVENT, true, []);
    expect((await pool.query(`SELECT count(*)::int AS n FROM calendar_proposals WHERE user_id = 'u3'`)).rows[0].n).toBe(2);
    expect(again).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('другое событие или тип — отдельное предложение', async () => {
    const a = await svc.saveProposal('u4', EVENT, true, []);
    const b = await svc.saveProposal('u4', { ...EVENT, title: 'Другой' }, true, []);
    const c = await svc.saveProposal('u4', EVENT, true, [], 'task');
    expect(new Set([a, b, c]).size).toBe(3);
  });
});
