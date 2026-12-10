/**
 * Поиск по тому, что уже записано: заметкам человека и резюме его прошлых разговоров.
 *
 * ⚠️ **Зачем.** Память ассистента была односторонней: `save_note` и
 * `create_document` писали, а прочитать записанное было нечем. Живой звонок
 * 13.11.2026 — человек просит «прочитай заметку, которую мы в прошлый раз
 * сделали», Роман отвечает «у меня нет прямого доступа читать твои заметки»,
 * и человек вынужден пересказывать вслух то, что уже сформулировано письменно.
 * Заметка при этом существовала. Спека:
 * `docs/superpowers/specs/2026-11-14-roman-recall-design.md`.
 *
 * Здесь только чистая логика: нормализация, счёт, потолки. Выборки — в
 * {@link RecallService}.
 */

/**
 * Вид записанного. `chat` добавлен в v2: переписка пары — такой же источник
 * подробности, как расшифровка звонка, и уезжает она за край окна «Из
 * переписки» ровно так же быстро.
 */
export type RecallKind = 'note' | 'talk' | 'chat';

/** Кандидат на выдачу: заметка или прошлый разговор, приведённые к одному виду. */
export interface RecallCandidate {
  kind: RecallKind;
  title: string;
  text: string;
  /** Когда это появилось, мс. 0 — источник даты не дал. */
  at: number;
}

/** Что уезжает в модель. */
export interface RecallItem {
  kind: RecallKind;
  title: string;
  /** дд.мм.гггг; пусто, если источник даты не дал. */
  date: string;
  text: string;
}

/**
 * Потолки выдачи. Найденный текст становится частью контекста Realtime и
 * дальше переигрывается в КАЖДОМ ходе разговора — то есть платится не один
 * раз. Та же причина, по которой в лаунчере стоит `PromptLimit`: длинный
 * кусок, доехавший до модели, стоит денег и размывает ответ.
 */
export const RECALL_MAX_ITEMS = 3;
export const RECALL_ITEM_CHARS = 1200;
export const RECALL_TOTAL_CHARS = 3000;

/**
 * Слова, которыми в живой речи ССЫЛАЮТСЯ на прошлое, а не описывают его.
 *
 * «Посмотри, что мы делали в прошлый раз» — здесь нет ни одного слова о теме,
 * и искать по ним бессмысленно: совпадёт либо всё, либо ничего. Такой запрос
 * считается неопределённым, и ответом на него служит самое свежее.
 *
 * Хранятся УЖЕ в виде корней (см. {@link stems}), иначе список не совпадёт
 * сам с собой.
 */
const STOP = new Set([
  'прошл', 'после', 'недав', 'ранее', 'тогда', 'котор', 'посмо', 'раз',
  'замет', 'разго', 'говор', 'делал', 'дела', 'вспом', 'помни', 'помн',
  'найди', 'поищи', 'напом', 'что', 'про', 'как', 'там', 'тот', 'та', 'то',
  'это', 'был', 'было', 'были', 'наш', 'наши', 'себе', 'еще', 'тема', 'теме',
  'тему', 'обсуж', 'конте', 'ссылк',
]);

/**
 * Грубые корни слов запроса или текста.
 *
 * Русская морфология тут не нужна: корпус маленький (десятки заметок, сотни
 * разговоров у человека), и обрезка слова до пяти букв склеивает «финансового»
 * с «финансами» достаточно надёжно. Слова короче четырёх букв не режутся —
 * иначе «дом» и «долг» стали бы одним словом.
 */
export function stems(s: string): string[] {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9]+/)
    .filter((w) => w.length > 2)
    .map((w) => (w.length > 3 ? w.slice(0, 5) : w));
}

/**
 * Текст ленты ДЛЯ МОДЕЛИ — без служебной разметки.
 *
 * ⚠️ Карточка звонка начинается с `{{voice_call: id=<uuid>}}` — это разметка для
 * виджета. В модель она уезжала как есть и съедала ~55 из 400 знаков строки
 * контекста. То же с адресами вложений: подпись файла нужна,
 * `/webhook/chat-uploads/<uuid>` — нет. Живёт здесь, а не в ContextService,
 * потому что те же строки поднимает recall по переписке.
 */
export function plainForModel(text: unknown): string {
  return String(text ?? '')
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Корни, по которым есть смысл искать. */
function meaningful(s: string): string[] {
  return stems(s).filter((w) => !STOP.has(w));
}

/** Запрос, в котором нет ни одного слова о теме, — «то, что в прошлый раз». */
export function isVague(query: string): boolean {
  return meaningful(query).length === 0;
}

/**
 * Корни для предфильтра в SQL: `ILIKE '%корень%'` по ним отсекает несовпавшее
 * до того, как расшифровки поедут в Node. Больше шести корней длинный OR не
 * ускоряет, а запрос раздувает.
 */
export function prefilterRoots(query: string, max = 6): string[] {
  return Array.from(new Set(meaningful(query))).slice(0, max);
}

/**
 * Окно вокруг реплики, которая лучше всего отвечает запросу, или null.
 *
 * ⚠️ Соседи — не вежливость. Цифра и вопрос, на который она отвечает, почти
 * никогда не в одной реплике: «на сколько вышло?» — «сто восемьдесят». Одна
 * строка без соседа читается как обрывок и толкает модель додумывать.
 *
 * Неопределённый запрос («то, что в прошлый раз») фрагмента не даёт намеренно:
 * дословно цитируют по теме, а не наугад — у свежего есть пересказ, этого хватает.
 */
export function bestWindow(
  texts: string[],
  query: string,
  radius: number,
): { from: number; to: number } | null {
  const q = meaningful(query);
  if (!q.length || !texts.length) return null;
  let bestIdx = -1;
  let best = 0;
  texts.forEach((t, i) => {
    const inText = new Set(stems(t));
    let s = 0;
    for (const w of q) if (inText.has(w)) s += 1;
    if (s > best) { best = s; bestIdx = i; }
  });
  if (bestIdx < 0) return null;
  return {
    from: Math.max(0, bestIdx - radius),
    to: Math.min(texts.length - 1, bestIdx + radius),
  };
}

/** Совпадение в заголовке весит больше: заголовок человек задавал сам и про тему. */
function score(c: RecallCandidate, q: string[]): number {
  const inTitle = new Set(stems(c.title));
  const inText = new Set(stems(c.text));
  let total = 0;
  for (const w of q) {
    if (inTitle.has(w)) total += 3;
    else if (inText.has(w)) total += 1;
  }
  return total;
}

/**
 * Отбор. Неопределённый запрос → свежее; определённый без совпадений → ПУСТО.
 *
 * ⚠️ Пустая выдача здесь — поведение, а не пробел. Если на вопрос про ипотеку
 * вернуть «самое свежее», модель уверенно перескажет вчерашний разговор про
 * другое. Честное «не нашёл, напомни двумя тезисами» дешевле выдумки.
 */
export function rankRecall(cands: RecallCandidate[], query: string): RecallCandidate[] {
  const byFresh = (a: RecallCandidate, b: RecallCandidate) => b.at - a.at;
  const q = meaningful(query);
  if (!q.length) return [...cands].sort(byFresh);
  return cands
    .map((c) => ({ c, s: score(c, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || byFresh(a.c, b.c))
    .map((x) => x.c);
}

function dateOf(at: number): string {
  if (!at) return '';
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

/** Обрез с многоточием ВНУТРИ потолка: заслон, нарушающий свой же предел, ничего не держит. */
function cut(text: string, cap: number): string {
  const t = String(text || '').trim();
  return t.length <= cap ? t : t.slice(0, cap - 1) + '…';
}

/** Потолки по числу элементов, по каждому и по сумме. */
export function capRecall(cands: RecallCandidate[]): RecallItem[] {
  const out: RecallItem[] = [];
  let left = RECALL_TOTAL_CHARS;
  for (const c of cands.slice(0, RECALL_MAX_ITEMS)) {
    // Огрызок в полсотни знаков не несёт смысла и только занимает место.
    if (left < 100) break;
    const text = cut(c.text, Math.min(RECALL_ITEM_CHARS, left));
    left -= text.length;
    out.push({ kind: c.kind, title: c.title, date: dateOf(c.at), text });
  }
  return out;
}
