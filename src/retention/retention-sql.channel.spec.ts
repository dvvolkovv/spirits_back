import { CURIOUS_SEGMENT_SQL, GENERAL_SEGMENT_SQL } from './retention-sql';

describe('сегменты возврата: веб-ветка — только веб', () => {
  it.each([
    ['общий', GENERAL_SEGMENT_SQL],
    ['любопытные', CURIOUS_SEGMENT_SQL],
  ])('%s: строки лички не попадают в веб-ветку', (_n, sql) => {
    const webBranch = sql.split('UNION ALL')[0];
    expect(webBranch).toMatch(/FROM custom_chat_history\s+WHERE sender_type='human' AND channel IS NULL/);
  });
});
