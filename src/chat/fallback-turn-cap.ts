import type { SdkCharge } from './chat.service';
import { TEST_USERS, TEST_USER_PATTERN } from '../common/test-users';

/**
 * Потолок аварийного хода — решение владельца 22.12.2026, бэклог b845f01a.
 *
 * 14–15.12.2026 на релее сутки не было Claude (кончился недельный лимит
 * подписки), ходы отвечала запасная модель. Её тариф CLI не знает, стоимость
 * хода релей не присылает, и списание шло по формуле из usage по цене Opus.
 * А запасная модель кэша не отдаёт: весь контекст считался полным входом, и
 * ход стоил 19 280 токенов там, где обычный — около 2 350. Переплату
 * возвращали руками, а узнали о ней из обращения в поддержку.
 *
 * Теперь аварийный ход (в done релея fallback === true) списывается не дороже
 * обычного хода этого человека: медиана его последних ходов, посчитанных по
 * счёту CLI (metadata.taken = 'turn'), за 30 дней. Своих ходов мало — медиана
 * таких ходов всех живых пользователей за 7 дней. Формула ниже потолка — берём
 * формулу. Разницу платформа берёт на себя: авария наша.
 *
 * Ход по выбору пользователя (рубильник, личный провайдер) — не авария: релей
 * шлёт fallback = false, потолок не применяется. Сами потолочные ходы пишутся с
 * taken = 'cap' и в медиану не попадают: медиана берётся только из 'turn'.
 */

/** Сколько своих ходов нужно, чтобы их медиана считалась ценой человека. */
export const MIN_OWN_TURNS = 5;
/** Сколько ходов всех пользователей нужно для общей медианы. */
export const MIN_GLOBAL_TURNS = 20;
/** Общая медиана живёт в памяти час: в аварию её спрашивает каждый ход. */
export const GLOBAL_TTL_MS = 3600_000;

const OWN_SQL = `
  SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY -amount) AS med, count(*)::int AS n
    FROM (SELECT amount FROM token_transactions
           WHERE user_id = $1 AND transaction_type = 'consumed'
             AND metadata->>'taken' = 'turn'
             AND created_at > now() - interval '30 days'
           ORDER BY created_at DESC
           LIMIT 50) t`;

// Тестовые аккаунты и синтетика (common/test-users.ts) — мимо: пробы
// мониторинга каждые 15 минут стоят сотни токенов и тянули бы медиану вниз.
const GLOBAL_SQL = `
  SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY -amount) AS med, count(*)::int AS n
    FROM token_transactions
   WHERE transaction_type = 'consumed'
     AND metadata->>'taken' = 'turn'
     AND created_at > now() - interval '7 days'
     AND user_id <> ALL($1::text[])
     AND user_id !~ $2`;

interface PgLike {
  query: (sql: string, params?: any[]) => Promise<{ rows: any[] }>;
}

interface LoggerLike {
  warn: (msg: string) => void;
}

/** Медиана из строки запроса; null — ходов меньше нужного или число не число. */
function median(row: any, min: number): number | null {
  const n = Number(row?.n || 0);
  const med = Number(row?.med);
  if (n < min || !Number.isFinite(med) || med <= 0) return null;
  return Math.ceil(med);
}

export class FallbackTurnCap {
  private global: { value: number | null; at: number } | null = null;

  constructor(
    private readonly pg: PgLike,
    private readonly logger?: LoggerLike,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Потолок аварийного хода человека в токенах; null — потолка нет (истории
   * нет ни у него, ни у всех, или база не ответила): тогда ход идёт по формуле,
   * как до 22.12.2026. Отказ базы не роняет ход — списание важнее потолка.
   */
  async forUser(userId: string): Promise<number | null> {
    try {
      const own = await this.pg.query(OWN_SQL, [userId]);
      const mine = median(own.rows[0], MIN_OWN_TURNS);
      if (mine !== null) return mine;
      return await this.globalMedian();
    } catch (e: any) {
      this.logger?.warn(`fallback-turn-cap: потолок не прочитан (${e?.message || 'unknown'}) — ход по формуле`);
      return null;
    }
  }

  private async globalMedian(): Promise<number | null> {
    const at = this.now();
    if (this.global && at - this.global.at < GLOBAL_TTL_MS) return this.global.value;
    const r = await this.pg.query(GLOBAL_SQL, [TEST_USERS, TEST_USER_PATTERN]);
    const value = median(r.rows[0], MIN_GLOBAL_TURNS);
    this.global = { value, at };
    return value;
  }
}

/**
 * Списание аварийного хода, опущенное до потолка. cap = null — ход не
 * аварийный или потолка нет: расчёт как есть. Доллары — в той же доле, что и
 * токены: `usd` — то, что легло в основу списания, по нему смотрят алерты.
 */
export function capFallbackCharge(charge: SdkCharge, cap: number | null): SdkCharge {
  if (cap === null || !(cap > 0) || charge.tokens <= cap) return charge;
  return {
    ...charge,
    tokens: cap,
    usd: charge.tokens > 0 ? (charge.usd * cap) / charge.tokens : charge.usd,
    taken: 'cap',
    note: `${charge.note} потолок_аварии=${cap} формула=${charge.tokens}`,
  };
}
