import { Pool } from 'pg';
import { CalendarService } from './calendar.service';
import { ProposalCardsStore } from './proposal-cards.store';

/** Карточки хода Telegram против живого Postgres (PROVISIONING_PG_URL). */
const PG = process.env.PROVISIONING_PG_URL;
const maybe = PG ? describe : describe.skip;
const SCHEMA = `proposal_cards_${process.pid}`;
const T1 = '11111111-1111-4111-a111-111111111111';
const T2 = '22222222-2222-4222-a222-222222222222';

maybe('ProposalCardsStore против живого Postgres', () => {
  jest.setTimeout(30_000);
  let admin: Pool;
  let pool: Pool;
  let cal: CalendarService;
  let store: ProposalCardsStore;
  const save = (title: string, turn: string | null, user = 'u') => cal.saveProposal(user, { title, datetime: '2027-01-14T15:00:00' }, true, [], 'event', turn);

  beforeAll(async () => {
    admin = new Pool({ connectionString: PG, max: 1 });
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = new Pool({ connectionString: PG, max: 6, options: `-c search_path=${SCHEMA}` });
    const pg = { query: (s: string, p?: any[]) => pool.query(s, p) } as any;
    cal = new CalendarService(pg, {} as any, {} as any, {} as any);
    store = new ProposalCardsStore(pg);
    await cal.ensureTable();
    await cal.ensureTable(); // колонки уже есть — второй старт их не трогает
  });
  afterEach(() => pool.query('DELETE FROM calendar_proposals'));
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('ход забирает только свои карточки и один раз, даже двумя запросами разом', async () => {
    const a = await save('Раз', T1);
    const b = await save('Два', T1);
    await save('Другой ход', T2);
    await save('Из веба', null);
    await save('Чужой', T1, 'другой');
    expect(await store.idsForTurn('u', T1)).toEqual([a, b]);
    const got = (await Promise.all([store.take('u', T1), store.take('u', T1)])).flat();
    expect(got.sort()).toEqual([a, b].sort());
    expect(await store.take('u', T1)).toEqual([]);
    expect(await store.idsForTurn('u', T1)).toHaveLength(2);
  });

  it('закрытое до отправки (в вебе успели нажать) карточкой не уходит', async () => {
    const id = await save('Раз', T1);
    await cal.setProposalStatus('u', id, 'accepted');
    expect(await store.take('u', T1)).toEqual([]);
  });

  it('новая карточка закрывает неотвеченную с тем же названием — свою, недавнюю, отправленную', async () => {
    const old = await save('Созвон ', T1);
    await store.take('u', T1);
    await store.setMessage(old, 5, 70);
    const other = await save('Приём', T1);
    await store.setMessage(other, 5, 71);
    const foreign = await save('Созвон', T1, 'другой');
    await store.setMessage(foreign, 6, 72);
    await pool.query(`UPDATE calendar_proposals SET created_at = now() - interval '5 minutes'`);
    const fresh = await save('созвон', T2);
    expect(await store.replace('u', 'созвон', [fresh])).toEqual([{ id: old, chatId: 5, messageId: 70 }]);
    expect((await cal.getProposal('u', old))!.status).toBe('dismissed');
    expect((await cal.getProposal('u', other))!.status).toBe('pending');
    expect(await store.replace('u', 'созвон', [fresh])).toEqual([]);
    await pool.query(`UPDATE calendar_proposals SET status = 'pending', created_at = now() - interval '2 hours' WHERE id = $1`, [old]);
    expect(await store.replace('u', 'созвон', [fresh])).toEqual([]);
  });

  it('чья карточка и когда ушла', async () => {
    const id = await save('Раз', T1);
    await store.take('u', T1);
    expect(await store.owner(id)).toEqual({ userId: 'u', sentAt: expect.any(Date) });
    expect(await store.owner(T2)).toBeNull();
  });
});
