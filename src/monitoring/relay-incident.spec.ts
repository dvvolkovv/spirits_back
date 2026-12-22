import {
  readRelayIncident, mskStamp, RECENT_INCIDENT_MS,
  RELAY_FALLBACK_COMPONENT, RELAY_FALLBACK_SINCE, RELAY_FALLBACK_LAST_SINCE,
} from './relay-incident';

/**
 * Авария релея для ИИ-поддержки (бэклог b845f01a): 15.12.2026 поддержка видела
 * только «anthropic: healthy» и ответила «всё работает штатно» посреди суточной
 * аварии.
 */

const NOW = Date.parse('2026-12-15T09:44:00Z');
const H = 3600_000;

function pgWith(rows: { component: string; alerted: boolean; updated_at: Date }[]) {
  const calls: any[][] = [];
  return {
    calls,
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push([sql, params]);
      return { rows };
    }),
  };
}

describe('readRelayIncident', () => {
  it('читает три строки журнала одним запросом', async () => {
    const pg = pgWith([]);
    await readRelayIncident(pg, NOW);
    expect(pg.calls).toHaveLength(1);
    expect(pg.calls[0][0]).toContain('FROM monitor_alert_state');
    expect(pg.calls[0][1]).toEqual([[RELAY_FALLBACK_COMPONENT, RELAY_FALLBACK_SINCE, RELAY_FALLBACK_LAST_SINCE]]);
  });

  it('аварий не было — null', async () => {
    await expect(readRelayIncident(pgWith([]), NOW)).resolves.toBeNull();
  });

  it('авария идёт — active и начало из SINCE', async () => {
    const since = new Date(NOW - 21 * H);
    const r = await readRelayIncident(pgWith([
      { component: RELAY_FALLBACK_COMPONENT, alerted: true, updated_at: new Date(NOW - H) },
      { component: RELAY_FALLBACK_SINCE, alerted: true, updated_at: since },
    ]), NOW);
    expect(r).toEqual({ active: true, since, endedAt: null });
  });

  it('авария идёт, начало неизвестно — since null, а не время напоминания', async () => {
    const r = await readRelayIncident(pgWith([
      { component: RELAY_FALLBACK_COMPONENT, alerted: true, updated_at: new Date(NOW - H) },
    ]), NOW);
    expect(r).toEqual({ active: true, since: null, endedAt: null });
  });

  it('закончилась на днях — конец из отбоя, начало из LAST_SINCE', async () => {
    const ended = new Date(NOW - 2 * 24 * H);
    const since = new Date(ended.getTime() - 24 * H);
    const r = await readRelayIncident(pgWith([
      { component: RELAY_FALLBACK_COMPONENT, alerted: false, updated_at: ended },
      { component: RELAY_FALLBACK_SINCE, alerted: false, updated_at: ended },
      { component: RELAY_FALLBACK_LAST_SINCE, alerted: true, updated_at: since },
    ]), NOW);
    expect(r).toEqual({ active: false, since, endedAt: ended });
  });

  it('LAST_SINCE позже отбоя — это не начало этой аварии, since null', async () => {
    const ended = new Date(NOW - 2 * H);
    const r = await readRelayIncident(pgWith([
      { component: RELAY_FALLBACK_COMPONENT, alerted: false, updated_at: ended },
      { component: RELAY_FALLBACK_LAST_SINCE, alerted: true, updated_at: new Date(NOW - H) },
    ]), NOW);
    expect(r).toEqual({ active: false, since: null, endedAt: ended });
  });

  it('LAST_SINCE снят (новая авария его сбросила, а начало не записалось) — since null', async () => {
    const ended = new Date(NOW - 2 * H);
    const r = await readRelayIncident(pgWith([
      { component: RELAY_FALLBACK_COMPONENT, alerted: false, updated_at: ended },
      { component: RELAY_FALLBACK_LAST_SINCE, alerted: false, updated_at: new Date(NOW - 20 * 24 * H) },
    ]), NOW);
    expect(r).toEqual({ active: false, since: null, endedAt: ended });
  });

  it('закончилась больше недели назад — null', async () => {
    const r = await readRelayIncident(pgWith([
      { component: RELAY_FALLBACK_COMPONENT, alerted: false, updated_at: new Date(NOW - RECENT_INCIDENT_MS - 1) },
    ]), NOW);
    expect(r).toBeNull();
  });
});

describe('mskStamp', () => {
  it('день, месяц и время по Москве', () => {
    expect(mskStamp(new Date('2026-12-15T09:15:00Z'))).toBe('15.12 12:15 МСК');
  });
});
