import { FallbackTurnCap, capFallbackCharge, GLOBAL_TTL_MS } from './fallback-turn-cap';
import { TEST_USERS, TEST_USER_PATTERN } from '../common/test-users';

/**
 * Потолок аварийного хода (бэклог b845f01a, решение владельца 22.12.2026):
 * ход запасной модели — не дороже медианы обычных ходов человека, нет истории —
 * медианы всех живых пользователей.
 */

type Row = { med: number | string | null; n: number };

function makePg(opts: { own?: Row; global?: Row; fail?: boolean }) {
  const calls: { sql: string; params: any[] }[] = [];
  const pg = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (opts.fail) throw new Error('connection terminated');
      if (/user_id = \$1/.test(sql)) return { rows: [opts.own ?? { med: null, n: 0 }] };
      return { rows: [opts.global ?? { med: null, n: 0 }] };
    }),
  };
  return { pg, calls };
}

describe('FallbackTurnCap.forUser', () => {
  it('своих обычных ходов достаточно — их медиана, вверх до целого; общую не спрашивает', async () => {
    const { pg, calls } = makePg({ own: { med: 2351.5, n: 12 }, global: { med: 4784, n: 365 } });
    const cap = new FallbackTurnCap(pg);
    await expect(cap.forUser('79001112233')).resolves.toBe(2352);
    expect(calls).toHaveLength(1);
    // Только ходы по счёту CLI: потолочные ('cap') и формульные ('usage') — мимо.
    expect(calls[0].sql).toContain(`metadata->>'taken' = 'turn'`);
    expect(calls[0].sql).toContain(`transaction_type = 'consumed'`);
    expect(calls[0].sql).toContain(`interval '30 days'`);
    expect(calls[0].params).toEqual(['79001112233']);
  });

  it('своих ходов меньше пяти — общая медиана без тестовых аккаунтов и синтетики', async () => {
    const { pg, calls } = makePg({ own: { med: 900, n: 4 }, global: { med: '4784', n: 365 } });
    const cap = new FallbackTurnCap(pg);
    await expect(cap.forUser('u-new')).resolves.toBe(4784);
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).toContain(`interval '7 days'`);
    expect(calls[1].sql).toContain(`metadata->>'taken' = 'turn'`);
    expect(calls[1].params).toEqual([TEST_USERS, TEST_USER_PATTERN]);
  });

  it('общая медиана живёт час: второй новичок в ту же аварию базу за ней не дёргает', async () => {
    let now = 1_000_000;
    const { pg, calls } = makePg({ own: { med: null, n: 0 }, global: { med: 4784, n: 365 } });
    const cap = new FallbackTurnCap(pg, undefined, () => now);
    await cap.forUser('a');
    await cap.forUser('b');
    expect(calls.filter((c) => /interval '7 days'/.test(c.sql))).toHaveLength(1);
    now += GLOBAL_TTL_MS;
    await cap.forUser('c');
    expect(calls.filter((c) => /interval '7 days'/.test(c.sql))).toHaveLength(2);
  });

  it('истории нет ни у кого — потолка нет (ход по формуле, как раньше)', async () => {
    const { pg } = makePg({ own: { med: null, n: 0 }, global: { med: 3000, n: 19 } });
    await expect(new FallbackTurnCap(pg).forUser('u')).resolves.toBeNull();
  });

  it('база не ответила — потолка нет, ход не падает, в лог — причина без userId', async () => {
    const { pg } = makePg({ fail: true });
    const warn = jest.fn();
    await expect(new FallbackTurnCap(pg, { warn }).forUser('79001112233')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('connection terminated');
    expect(String(warn.mock.calls[0][0])).not.toContain('79001112233');
  });
});

describe('capFallbackCharge', () => {
  const FORMULA = {
    tokens: 19_280, usd: 2.6778, source: 'usage' as const, taken: 'usage' as const,
    note: 'weighted=535555 implied=$2.6778 ход=? взято=usage сессия=$0.0000',
    formulaUsd: 2.6778, turnUsd: null,
  };

  it('формула выше потолка — списание опущено до потолка, доллары в той же доле, taken=cap', () => {
    const c = capFallbackCharge(FORMULA, 2352);
    expect(c.tokens).toBe(2352);
    expect(c.usd).toBeCloseTo((2.6778 * 2352) / 19_280, 6);
    expect(c.taken).toBe('cap');
    expect(c.source).toBe('usage');
    // В раскладе видно и потолок, и что насчитала бы формула: по нему
    // разбирают pm2-логи.
    expect(c.note).toContain('взято=usage');
    expect(c.note).toContain('потолок_аварии=2352');
    expect(c.note).toContain('формула=19280');
  });

  it('формула не выше потолка — без изменений', () => {
    expect(capFallbackCharge({ ...FORMULA, tokens: 1800 }, 2352)).toEqual({ ...FORMULA, tokens: 1800 });
    expect(capFallbackCharge({ ...FORMULA, tokens: 2352 }, 2352).taken).toBe('usage');
  });

  it('потолка нет — без изменений', () => {
    expect(capFallbackCharge(FORMULA, null)).toBe(FORMULA);
    expect(capFallbackCharge(FORMULA, 0)).toBe(FORMULA);
    expect(capFallbackCharge(FORMULA, NaN)).toBe(FORMULA);
  });
});
