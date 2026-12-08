/**
 * Списание за оборванный ход — за то, что успело прийти (решение владельца
 * 16–17.11.2026, спек docs/superpowers/specs/2026-11-17-partial-turn-billing-design.md).
 *
 * До 17.11 ход без финального ответа (`done.failed` от релея) не
 * тарифицировался вовсе, а релей писал человеку «Токены за этот ход не
 * списаны». Теперь частичный ответ, оборванный сбоем, списывается по
 * фактическому расходу хода — той же формулой, что у обычного
 * (ChatService.computeSdkCharge).
 *
 * Правило одно на индикатор «N токенов» в `end` и на точку списания — у
 * веб-хода (streamUniversalAgent) и у хода с файлом (uploadAndChat →
 * persistUploadTurn). Разойдись они, человек увидел бы одно, а списалось бы
 * другое. Отказ CLI, долетевший текстом, добавляет ChatService.turnBilling.
 */

/**
 * Обрывы, после которых человек мог что-то получить (решение владельца 17.11.2026):
 * - transient_after_partial — связь с моделью оборвалась посреди ответа;
 * - max_turns — задача не уложилась в три захода, большая часть работы сделана;
 * - preempted — человек сам отправил новое сообщение, ответ прерван;
 * - transient_after_write — связь оборвалась после действия (картинка, запись в календарь).
 *
 * Не входят — сбой до ответа: cli_fatal и transient (релей), cli_fatal_text
 * (отказ CLI, долетевший текстом), relay_draining и relay_superseded
 * (шлагбаум выката).
 */
export const PARTIAL_BILLED_REASONS: ReadonlySet<string> = new Set([
  'transient_after_partial',
  'max_turns',
  'preempted',
  'transient_after_write',
]);

/**
 * Причины, которым текста модели НЕ достаточно: нужен артефакт — файл, который
 * человек унёс с собой (уточнение 08.12.2026, тикет 5bc027b9-96d2-4799-8a13-3740c7173763).
 *
 * У max_turns ход упёрся в потолок шагов, не дойдя до финального ответа, и
 * текст, который успел уйти, — это рассказ о работе, а не работа. В тикете:
 * 636 знаков («Смотрю, какие материалы… Пишу расчётную часть моде») стоили
 * 28 251 токена, результата не было, следующий ход собрал всё заново и списал
 * ещё 26 943. За 14 дней таких ходов прошло 10 на 335 735 токенов, у девяти
 * текст был 340–1118 знаков — то есть ровно такие же обрывки рассказа.
 *
 * Остальные три причины остаются как были: там текст модели и есть ответ
 * (transient_after_partial, preempted) либо действие уже совершено
 * (transient_after_write).
 */
export const PARTIAL_NEEDS_ARTIFACT: ReadonlySet<string> = new Set(['max_turns']);

export interface TurnDelivery {
  /** done.failed от релея — или сбой, выставленный бэком (шлагбаум, отказ CLI текстом). */
  failed: boolean;
  failReason: string;
  /** Символы текста МОДЕЛИ, ушедшие человеку (delta/text/result), — без служебных реплик релея. */
  modelChars: number;
  /** Файлы хода, ушедшие человеку (outputFiles релея). */
  files: number;
}

export interface BillingDecision {
  billable: boolean;
  /** Списано за оборванный ход — причина обрыва, иначе undefined. */
  partial?: string;
}

/**
 * Служебная реплика релея («ответ оборван…») «пришедшим» не считается: она
 * приходит и тогда, когда модель не успела сказать ни слова. Поэтому
 * modelChars считается без неё.
 *
 * Что считается «пришедшим», зависит от причины: обычным хватает текста
 * модели, причинам из PARTIAL_NEEDS_ARTIFACT — только файл.
 */
export function billingDecision(d: TurnDelivery): BillingDecision {
  if (!d.failed) return { billable: true };
  if (!PARTIAL_BILLED_REASONS.has(d.failReason)) return { billable: false };
  const delivered = PARTIAL_NEEDS_ARTIFACT.has(d.failReason)
    ? d.files > 0
    : d.modelChars > 0 || d.files > 0;
  return delivered ? { billable: true, partial: d.failReason } : { billable: false };
}
