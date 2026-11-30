import { deidentify } from './deidentify';
import { cleanLine, parseModelJson } from './insights-text';
import { FRICTION_TYPES, type Conversation, type FrictionType, type Label } from './insights.types';
import { MAX_PROMPT_BYTES, promptBytes } from './prompt-size';

export const LABEL_MODEL = 'claude-haiku-4-5';
export const LABEL_BATCH = 8;
/**
 * Таймаут разметки одной пачки (на каждую из двух попыток callModel).
 * 240 с, а не 120: проверка 01.11.2026 через общий рубильник модели — на Kimi
 * пачка размечалась 117 с при потолке 120 с. Прогон идёт под advisory-локом,
 * пачки — по одной; при ~10 пачках в неделю даже худший случай (обе попытки
 * каждой пачки до упора плюс по минуте на запасных) укладывается в 3 часа,
 * после которых reapStale считает прогон оборванным.
 */
export const LABEL_TIMEOUT_MS = 240_000;
export const MAX_CONVERSATION_CHARS = 12_000;
const ASSISTANT_HEAD = 400;
const ASSISTANT_TAIL = 200;
// Длинную реплику человека тоже сокращаем: 25.11 просьба на 11,7 тыс. знаков
// съела весь потолок разговора, ответ ассистента отрезался, и разметчик
// записал «ассистент ничего не ответил», хотя план был собран.
const USER_HEAD = 2000;
const USER_TAIL = 500;

export const LABEL_SYSTEM = `Ты помогаешь команде Linkeon находить затыки продукта в разговорах пользователей с AI-ассистентами.
Затык — место, где человек не получил того, за чем пришёл. Типы:
- missing — просит то, чего в Linkeon нет (функцию, интеграцию, формат);
- confused — не находит функцию, путает похожие разделы, не понимает, как сделать;
- assistant — ассистент ответил неверно, отказал без причины, обещал и не сделал, ответил не по своей роли;
- failure — технический сбой: пустой ответ, обрыв, ошибка инструмента;
- money — непонятное списание, не получилось пополнить, «дорого»;
- silent — человек переспрашивает, повторяет вопрос, пишет «?» без ответа, бросает разговор сразу после ответа.

Длинные разговоры обрезаны меткой «дальше разговор обрезан» — она говорит, сколько реплик и ответов ассистента не показано. Судить о молчании ассистента — только по видимой части: скрытый обрезкой ответ не silent и не failure.

Правила:
- Отмечай только явные затыки. Обычный удачный разговор — пустой список items.
- about — суть своими словами, до 140 знаков, в продуктовых терминах. Без цитат: слова людей — только своими словами; в «ёлочках» можно лишь короткие названия разделов и кнопок. Без имён, без чисел, без деталей, по которым можно узнать человека, его дело или его здоровье. Про здоровье и психологию — не глубже темы («вопрос о здоровье»).
- Тексты уже обезличены: метки [имя], [телефон], [почта], [ссылка: …], [число] не раскрывай и не повторяй.
- severity: 1 — мелочь, 2 — мешает, 3 — человек ушёл ни с чем.

Ответь ТОЛЬКО JSON-массивом, без пояснений:
[{"conv": <номер разговора>, "items": [{"type": "<тип>", "about": "<суть>", "severity": 1}]}]`;

export interface LabelInput {
  person: number;
  conversation: Conversation;
}

function clip(text: string, head: number, tail: number): string {
  const chars = Array.from(text);
  if (chars.length <= head + tail + 50) return text;
  return `${chars.slice(0, head).join('')} […] ${chars.slice(-tail).join('')}`;
}

/** Разговор текстом для модели: обезличен, длинные реплики сокращены, не длиннее MAX_CONVERSATION_CHARS. */
export function renderConversation(c: Conversation, names: readonly string[]): string {
  const lines: string[] = [];
  let used = 0;
  for (const [i, t] of c.turns.entries()) {
    const text = t.role === 'assistant' ? clip(t.text, ASSISTANT_HEAD, ASSISTANT_TAIL) : clip(t.text, USER_HEAD, USER_TAIL);
    const line = `${t.role === 'user' ? 'Человек' : 'Ассистент'}: ${deidentify(text, names)}`;
    if (used + line.length > MAX_CONVERSATION_CHARS) {
      const rest = c.turns.slice(i);
      const replies = rest.filter((r) => r.role === 'assistant').length;
      lines.push(`[…дальше разговор обрезан; не показано реплик: ${rest.length}, из них ответов ассистента: ${replies}…]`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export interface LabelBatch {
  inputs: LabelInput[];
  /** Ровно то, что уйдёт модели: по нему и мерили предел. */
  prompt: string;
}

function block(n: number, b: LabelInput, body: string): string {
  return `Разговор ${n} (ассистент «${b.conversation.assistant}»):\n${body}`;
}

/**
 * Пачки разметки по порядку: до LABEL_BATCH разговоров и не больше
 * MAX_PROMPT_BYTES вместе с инструкцией (см. prompt-size.ts). Один разговор
 * не длиннее MAX_CONVERSATION_CHARS и в предел влезает всегда.
 */
export function labelBatches(inputs: readonly LabelInput[], namesOf: (userId: string) => readonly string[]): LabelBatch[] {
  const budget = MAX_PROMPT_BYTES - promptBytes(LABEL_SYSTEM);
  const out: LabelBatch[] = [];
  let cur: Array<{ input: LabelInput; body: string }> = [];
  let used = 0;
  const flush = () => {
    out.push({ inputs: cur.map((c) => c.input), prompt: cur.map((c, i) => block(i + 1, c.input, c.body)).join('\n\n') });
    cur = [];
    used = 0;
  };
  for (const input of inputs) {
    const body = renderConversation(input.conversation, namesOf(input.conversation.userId));
    // Номер — с запасом по разрядам (в пачке он не больше LABEL_BATCH), +2 — разделитель блоков.
    const size = promptBytes(block(LABEL_BATCH, input, body)) + 2;
    if (cur.length && (cur.length === LABEL_BATCH || used + size > budget)) flush();
    cur.push({ input, body });
    used += size;
  }
  if (cur.length) flush();
  return out;
}

/**
 * Разбор ответа разметки. null — ответ не по форме (повод повторить вызов);
 * [] — затыков нет. Человек и ассистент берутся из пачки, а не из ответа:
 * модель знает только номер разговора.
 */
export function parseLabels(text: string, batch: readonly LabelInput[]): Label[] | null {
  const data = parseModelJson(text);
  if (!Array.isArray(data)) return null;
  const out: Label[] = [];
  for (const row of data as any[]) {
    const input = batch[Number(row?.conv) - 1];
    if (!input || !Array.isArray(row?.items)) continue;
    for (const item of row.items) {
      const type = item?.type as FrictionType;
      if (!FRICTION_TYPES.includes(type)) continue;
      const about = cleanLine(item?.about, 140);
      if (!about) continue;
      const sev = Number(item?.severity);
      out.push({
        person: input.person,
        assistant: input.conversation.assistant,
        type,
        about,
        severity: sev === 1 || sev === 3 ? sev : 2,
      });
    }
  }
  return out;
}
