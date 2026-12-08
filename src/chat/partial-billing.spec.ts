import {
  billingDecision, PARTIAL_BILLED_REASONS, PARTIAL_NEEDS_ARTIFACT, TurnDelivery,
} from './partial-billing';

/**
 * Списание за оборванный ход (решение владельца 16–17.11.2026, спек
 * docs/superpowers/specs/2026-11-17-partial-turn-billing-design.md, §1).
 * Таблица: успех; четыре причины из списка — с текстом модели, с файлом, без
 * того и другого; причины вне списка — даже с текстом и файлами.
 */

const LISTED = ['transient_after_partial', 'max_turns', 'preempted', 'transient_after_write'];
/** Причины, которым хватает текста модели: у max_turns текст — это рассказ о работе. */
const TEXT_IS_ENOUGH = LISTED.filter((r) => r !== 'max_turns');
// cli_fatal и transient — сбой до ответа на релее; cli_fatal_text — отказ CLI,
// долетевший текстом; relay_draining и relay_superseded — шлагбаум выката;
// unknown — done.failed без причины (релей старой сборки).
const NOT_LISTED = ['cli_fatal', 'transient', 'cli_fatal_text', 'relay_draining', 'relay_superseded', 'unknown'];

const failed = (failReason: string, o: Partial<TurnDelivery> = {}): TurnDelivery =>
  ({ failed: true, failReason, modelChars: 0, files: 0, ...o });

describe('billingDecision', () => {
  it('успешный ход списывается как раньше — с текстом и без', () => {
    expect(billingDecision({ failed: false, failReason: '', modelChars: 120, files: 0 })).toEqual({ billable: true });
    expect(billingDecision({ failed: false, failReason: '', modelChars: 0, files: 0 })).toEqual({ billable: true });
  });

  it('в списке ровно четыре причины решения владельца', () => {
    expect([...PARTIAL_BILLED_REASONS].sort()).toEqual([...LISTED].sort());
  });

  it.each(TEXT_IS_ENOUGH)('%s с текстом модели — списание с пометкой причины', (reason) => {
    expect(billingDecision(failed(reason, { modelChars: 15 }))).toEqual({ billable: true, partial: reason });
  });

  it.each(LISTED)('%s с файлом без текста — тоже списание', (reason) => {
    expect(billingDecision(failed(reason, { files: 1 }))).toEqual({ billable: true, partial: reason });
  });

  it.each(LISTED)('%s без текста и файлов (одна служебная реплика) — не списывается', (reason) => {
    expect(billingDecision(failed(reason))).toEqual({ billable: false });
  });

  it.each(NOT_LISTED)('%s вне списка — не списывается и с текстом, и с файлами', (reason) => {
    expect(billingDecision(failed(reason, { modelChars: 500, files: 2 }))).toEqual({ billable: false });
  });
});

/**
 * ⚠️ Уточнение 08.12.2026 (тикет поддержки 5bc027b9-96d2-4799-8a13-3740c7173763).
 *
 * Правило 17.11 списывало max_turns за любой пришедший текст модели, потому что
 * «большая часть работы сделана». На живых данных это не подтвердилось: у хода,
 * упёршегося в потолок шагов, до человека доходит РАССКАЗ О РАБОТЕ, а не работа.
 * В тикете: ход 14:30 UTC, 636 знаков («Смотрю, какие материалы… Пишу расчётную
 * часть моде»), списано 28 251 токена; результата нет — следующий ход собрал всё
 * заново и списал ещё 26 943. За 14 дней так прошло 10 ходов и 335 735 токенов,
 * у девяти из них текст был 340–1118 знаков.
 *
 * Поэтому у max_turns «пришедшим» считается только АРТЕФАКТ — файл, который
 * человек унёс с собой. Остальные три причины не меняются: там текст модели и
 * есть ответ (transient_after_partial, preempted) либо действие уже совершено
 * (transient_after_write).
 */
describe('billingDecision — max_turns требует артефакта', () => {
  it('артефакта требует ровно max_turns', () => {
    expect([...PARTIAL_NEEDS_ARTIFACT]).toEqual(['max_turns']);
  });

  it('max_turns с одним текстом модели — НЕ списывается, сколько бы его ни было', () => {
    expect(billingDecision(failed('max_turns', { modelChars: 636 }))).toEqual({ billable: false });
    expect(billingDecision(failed('max_turns', { modelChars: 5869 }))).toEqual({ billable: false });
  });

  it('max_turns с файлом — списывается: человек унёс результат', () => {
    expect(billingDecision(failed('max_turns', { files: 1 })))
      .toEqual({ billable: true, partial: 'max_turns' });
    expect(billingDecision(failed('max_turns', { modelChars: 636, files: 2 })))
      .toEqual({ billable: true, partial: 'max_turns' });
  });

  it('у остальных причин текста по-прежнему достаточно', () => {
    for (const reason of TEXT_IS_ENOUGH) {
      expect(billingDecision(failed(reason, { modelChars: 1 }))).toEqual({ billable: true, partial: reason });
    }
  });
});
