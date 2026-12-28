import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';
import { PaymentsService } from './payments.service';
import { TokensSchemaService } from '../tokens/tokens-schema.service';

/**
 * Один платёж — одно зачисление, против живого Postgres.
 *
 * Рядом (payment-once.spec.ts) то же проверяется на подставной базе, но она
 * повторяет наше представление о том, как Postgres ведёт себя при встречных
 * UPDATE. Здесь отвечает он сам.
 *
 * Встреча не на паузах: каждый вызов перед первой записью ждёт, пока до своей
 * первой записи дойдут остальные. То есть все уже прочитали «не оплачен».
 *
 * КАК ГОНЯТЬ. База нужна новая на каждый прогон: снимок схемы второй раз в
 * ту же базу не ляжет.
 *
 *   dropdb --if-exists pay_once && createdb pay_once
 *   PAYMENTS_PG_URL=postgresql://.../pay_once npx jest src/payments/payment-once
 */
const PG = process.env.PAYMENTS_PG_URL;
const maybe = PG ? describe : describe.skip;

const TRUNCATE = 'TRUNCATE payments, ai_profiles_consolidated, token_transactions RESTART IDENTITY CASCADE';
const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

maybe('processSucceededPayment против живого Postgres', () => {
  jest.setTimeout(60_000);
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG, max: 12 });
    // Снимок схемы сбрасывает search_path на всю сессию — отдельное соединение,
    // которое потом уничтожается (см. add-tokens-race.integration.spec.ts).
    const loader = await pool.connect();
    try {
      await loader.query(read('base', 'migrations', '001_core_schema.sql'));
    } finally {
      loader.release(true);
    }
    for (const t of ['payments', 'ai_profiles_consolidated', 'token_transactions']) {
      const n = await pool.query(`SELECT count(*)::int AS n FROM ${t}`);
      if (n.rows[0].n > 0) throw new Error(`PAYMENTS_PG_URL указывает на непустую базу (${t}) — нужна одноразовая`);
    }
    await pool.query(read('payments', 'migrations', '001_priem_provider.sql'));
    await new TokensSchemaService({ query: (s: string, p?: any[]) => pool.query(s, p) } as any).onModuleInit();
  });

  afterAll(async () => {
    await pool?.query(TRUNCATE);
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(TRUNCATE);
    await pool.query(`INSERT INTO ai_profiles_consolidated (user_id, tokens) VALUES ('u1', 1000)`);
    await pool.query(
      `INSERT INTO payments (payment_id, user_id, package_id, amount, tokens, status) VALUES ('p1', 'u1', 'starter', 149, 50000, 'pending')`,
    );
  });

  /** n сервисов, которые доходят до первой записи вместе. */
  function racers(n: number) {
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    return Array.from({ length: n }, () => {
      let passed = false;
      const query = async (sql: string, params?: any[]) => {
        if (!passed && /UPDATE|INSERT|add_user_tokens/i.test(sql)) {
          passed = true;
          if (++arrived === n) open();
          await gate;
        }
        return pool.query(sql, params);
      };
      return new PaymentsService({ query } as any, null as any, undefined);
    });
  }

  const state = async () => {
    const r = await pool.query(
      `SELECT (SELECT tokens::int FROM ai_profiles_consolidated WHERE user_id = 'u1') AS balance,
              (SELECT count(*)::int FROM token_transactions WHERE metadata->>'payment_id' = 'p1') AS credits,
              (SELECT status::text FROM payments WHERE payment_id = 'p1') AS status,
              (SELECT completed_at IS NOT NULL FROM payments WHERE payment_id = 'p1') AS completed`,
    );
    return r.rows[0];
  };

  it('пять встречных вызовов зачисляют один раз', async () => {
    const res = await Promise.all(racers(5).map((s) => s.processSucceededPayment('p1', 'u1')));
    expect(await state()).toEqual({ balance: 51000, credits: 1, status: 'succeeded', completed: true });
    expect(res.filter(Boolean)).toHaveLength(1);
  });

  it('начисление упало — платёж остаётся неоплаченным, повтор зачисляет', async () => {
    await pool.query(`ALTER TABLE token_transactions ADD CONSTRAINT t_fail CHECK (amount < 0) NOT VALID`);
    const [svc] = racers(1);
    try {
      await expect(svc.processSucceededPayment('p1', 'u1')).rejects.toThrow(/t_fail/);
    } finally {
      await pool.query('ALTER TABLE token_transactions DROP CONSTRAINT t_fail');
    }
    expect(await state()).toEqual({ balance: 1000, credits: 0, status: 'pending', completed: false });
    await expect(svc.processSucceededPayment('p1', 'u1')).resolves.toBe(true);
    expect(await state()).toEqual({ balance: 51000, credits: 1, status: 'succeeded', completed: true });
  });

  it('платёж, помеченный отменённым раньше времени, всё ещё можно зачислить', async () => {
    await pool.query(`UPDATE payments SET status = 'canceled' WHERE payment_id = 'p1'`);
    const [svc] = racers(1);
    await expect(svc.processSucceededPayment('p1', 'u1')).resolves.toBe(true);
    expect((await state()).balance).toBe(51000);
  });
});
