import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StartTimeline } from './start-timeline.js';

/**
 * Бэклог f1f04ce5: ts реплики пишется после того, как она доиграла, а
 * started_at звонка — до старта агента, поэтому по базе тишину первых секунд
 * не измерить. Строка лога даёт её напрямую.
 */
describe('StartTimeline', () => {
  test('первая речь: от задания и тишина после входа человека', () => {
    const t = new StartTimeline(1_000);
    t.human(3_800);
    assert.equal(t.speaking(6_300), '[старт] первая речь +5.3 с от задания; человек вошёл +2.8 с, тишина после входа 2.5 с');
  });

  test('строка — один раз, на первую речь', () => {
    const t = new StartTimeline(0);
    t.human(1_000);
    assert.ok(t.speaking(2_000));
    assert.equal(t.speaking(9_000), null);
  });

  test('вход человека учитывается первый', () => {
    const t = new StartTimeline(0);
    t.human(1_000);
    t.human(5_000);
    assert.match(t.speaking(3_000) ?? '', /человек вошёл \+1\.0 с, тишина после входа 2\.0 с/);
  });

  test('заговорили раньше, чем вошёл человек', () => {
    const t = new StartTimeline(0);
    assert.equal(t.speaking(2_500), '[старт] первая речь +2.5 с от задания; человека в комнате ещё нет');
  });
});
