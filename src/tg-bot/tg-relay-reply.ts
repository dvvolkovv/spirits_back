/**
 * Ответ ассистента релея → то, что уходит в Telegram (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 2). Промпт релея написан под
 * веб: разметка, картинки `![](адрес)`, метки `[VIDEO_JOB:…]`. Бот шлёт
 * простой текст, картинки — фото.
 *
 * Метки видео только вырезаются: generate_video запрещает модели их писать,
 * и в тексте они бывают, только когда модель копирует их из общей с вебом
 * истории лички, — бот прислал бы старый ролик ещё раз. Видео хода берёт
 * runChannelTurn по метке хода (video_jobs.chat_turn_id,
 * ChannelTurnResult.videoJobIds).
 */

import { CABINET_ORIGIN } from '../platform-kb/section-links';

/*
 * Регулярки — без квадратичного бэктрекинга: ответ модели разбирается в
 * процессе API (pm2 — один процесс), и злая строка из сотни тысяч «[» или
 * пробелов держала бы его секундами. Поэтому текст в скобках не захватывает
 * «[» (`[^\][]`), адрес — ни «[», ни «]», а разделитель таблицы проверяется по
 * обрезанной строке без крайних `\s*`.
 *
 * Адрес — с одним уровнем скобок: `https://a/x_(1).png`, вики `Foo_(bar)`.
 * Картинка — с любым адресом: не по http (`data:`, путь) она вырезается
 * целиком, а не остаётся в тексте простынёй base64.
 */
const URL_BODY = String.raw`(?:[^\s()[\]]|\([^\s()[\]]*\))+`;
const IMAGE_RE = new RegExp(String.raw`!\[[^\][]*\]\((${URL_BODY})\)`, 'g');
const LINK_RE = new RegExp(String.raw`\[([^\][]+)\]\((${URL_BODY})\)`, 'g');
/**
 * Метка `{{слово:…}}` — только из известного набора и только с двоеточием:
 * оно есть у всех настоящих меток, а `{{name}}`, `{{link}}`, `{{image}}` в
 * обычном тексте — заглушки («подставьте {{link}}»), их не трогаем.
 * - Кабинета (spirits_front src/utils/customMarkdown.tsx): audio, button,
 *   link, meeting_join, voice_call — модель копирует их из общей с вебом
 *   истории лички.
 * - Старого пути бота (extractOutgoingMarkers в tg-bot.service.ts): image,
 *   image_edit, image_compose, upscale, video, file — из истории группы
 *   (history холодного старта — из tg_bot_messages). В ходе через релей
 *   картинки и файлы приходят инструментами: маркер не исполняется, а
 *   вырезается.
 */
const WEB_TAG_RE =
  /\{\{\s*(audio|button|link|meeting_join|voice_call|image_compose|image_edit|image|upscale|video|file)\s*:([^{}]*)\}\}/gi;
/** Строка-разделитель целиком: `***`, `* * *`, `- - -`, `___` — по строке после trim(). */
const HR_RE = /^([-*_])(?:\s*\1){2,}$/;
/** Ведущие `>` цитаты, в том числе вложенной. */
const QUOTE_RE = /^\s{0,3}(?:>\s?)+/;
const VIDEO_JOB_RE = /\[VIDEO_JOB:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]/gi;
/** Метки, которые веб рисует карточками; их инструменты в Telegram на этапе 1 выключены. */
const WEB_MARKER_RE = /\[CALENDAR_PROPOSAL:[^\][]*\]/gi;
/** Разделитель таблицы — по строке после trim(). */
const TABLE_RULE_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;
/** Ответ модели столько не бывает; дальше — только время разбора. */
const MAX_INPUT = 200_000;
/**
 * Заглушка инлайн-кода: символы из области частного использования — в тексте
 * модели их нет (на всякий случай вычищаются), а правила разметки их не видят.
 */
const CODE_OPEN = String.fromCharCode(0xe000);
const CODE_CLOSE = String.fromCharCode(0xe001);
const CODE_MARKS_RE = new RegExp(`[${CODE_OPEN}${CODE_CLOSE}]`, 'g');
const CODE_SLOT_RE = new RegExp(`${CODE_OPEN}(\\d+)${CODE_CLOSE}`, 'g');
/**
 * Курсив звёздочками: снаружи — не звёздочка, не буква и не цифра, внутри —
 * без звёздочек и без пробела по краям. Иначе `2*3*4` и `*.xlsx и *.csv`
 * теряли звёздочки.
 */
const STAR_ITALIC_RE = /(^|[^*\p{L}\p{N}])\*(?=\S)([^*]*?[^*\s])\*(?![*\p{L}\p{N}])/gu;

export interface RelayReplyParts {
  text: string;
  images: string[];
}

/** Длиннее MAX_INPUT — обрезать с «…», не разрезая суррогатную пару. */
function capInput(s: string): string {
  if (s.length <= MAX_INPUT) return s;
  let cut = s.slice(0, MAX_INPUT);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export function splitRelayReply(raw: string): RelayReplyParts {
  const images: string[] = [];
  let text = capInput(raw).replace(IMAGE_RE, (_m, url: string) => {
    if (/^https?:\/\//i.test(url) && !images.includes(url)) images.push(url);
    return '';
  });
  text = text.replace(VIDEO_JOB_RE, '');
  text = text.replace(WEB_MARKER_RE, '');
  return { text: toTelegramText(text), images };
}

/**
 * Markdown веба → простой текст. Бот шлёт без parse_mode: значки разметки
 * остались бы в сообщении как есть. Подчёркивания внутри слов не трогаем — они
 * бывают в именах файлов и адресах. Инлайн-код уходит в заглушки до разбора
 * строки и возвращается в конце как есть: формула `=B2*C2*D2` — не курсив.
 */
export function markdownToTelegramText(md: string): string {
  return toTelegramText(capInput(md));
}

function toTelegramText(md: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const source of md.replace(/\r\n/g, '\n').replace(CODE_MARKS_RE, '').split('\n')) {
    if (/^\s*```/.test(source)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(source);
      continue;
    }
    // Цитата — без «>»: дальше строка разбирается как обычная (`> - пункт` → `• пункт`).
    const raw = source.replace(QUOTE_RE, '');
    if (HR_RE.test(raw.trim()) || TABLE_RULE_RE.test(raw.trim())) continue;
    const codes: string[] = [];
    let line = raw.replace(/`([^`]+)`/g, (_m, c: string) => `${CODE_OPEN}${codes.push(c) - 1}${CODE_CLOSE}`);
    const trimmed = line.trim();
    if (trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|')) {
      // Пустые ячейки остаются: иначе столбцы съезжают.
      line = trimmed.slice(1, -1).split('|').map((c) => c.trim()).join(' — ');
    }
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    line = line.replace(/^(\s*)[-*+]\s+/, '$1• ');
    line = line.replace(WEB_TAG_RE, (_m, tag: string, body: string) => webTagText(tag, body));
    line = line.replace(LINK_RE, (_m, t: string, u: string) => linkText(t, u));
    // Курсив — до жирного: в `**Важно: *срок* до**` жирное правило не видит
    // пары из-за звёздочек внутри. И ещё раз после: от `***жирный курсив***`
    // жирное оставляет `*…*`.
    line = line.replace(STAR_ITALIC_RE, '$1$2');
    line = line.replace(/\*\*([^*]+)\*\*/g, '$1');
    line = line.replace(STAR_ITALIC_RE, '$1$2');
    // Курсив `_…_` — так релей помечает служебные реплики: `_(Ответила запасная
    // модель.)_`. Только на границах слов, чтобы my_plan_v2.xlsx остался целым.
    line = line.replace(/(^|\s)_([^_\n]+?)_(?=$|\s|[.,!?:;)])/g, '$1$2');
    line = line.replace(CODE_SLOT_RE, (_m, i: string) => codes[Number(i)]);
    out.push(line.trimEnd());
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Ссылка markdown → «текст: адрес». Путь (`/profile?open=zoom` — так
 * ассистенты дают адреса разделов кабинета) — от кабинета: в Telegram
 * «/profile» бот принял бы за команду. Почта и телефон — без схемы: Telegram
 * сам делает их нажимаемыми. `//чужой.адрес` и прочие схемы (`javascript:`) —
 * только текст: адрес не наш и не для простого текста.
 */
function linkText(text: string, url: string): string {
  let abs: string;
  if (/^https?:\/\//i.test(url)) abs = url;
  else if (url.startsWith('/') && !url.startsWith('//')) abs = `${CABINET_ORIGIN}${url}`;
  else if (/^mailto:/i.test(url)) abs = url.slice('mailto:'.length).split('?')[0];
  else if (/^tel:/i.test(url)) abs = url.slice('tel:'.length);
  else return text;
  if (!abs) return text;
  return text.trim() === abs ? abs : `${text}: ${abs}`;
}

/**
 * Метка (WEB_TAG_RE) → текст. Ссылка — «текст: адрес» (путь — от кабинета:
 * в Telegram «/profile» бот принял бы за команду), кнопка — её подпись.
 * Остальное — озвучка, звонок, встреча и маркеры старого пути бота —
 * вырезается: в Telegram оно не оживёт. Разбор — как у кабинета: у
 * ссылки адрес — всё после «url:», у кнопки подпись — до первой «|».
 */
function webTagText(tag: string, body: string): string {
  const bar = body.indexOf('|');
  const label = (bar < 0 ? body : body.slice(0, bar)).trim();
  switch (tag.toLowerCase()) {
    case 'button':
      return label;
    case 'link': {
      const url = bar < 0 ? '' : body.slice(bar + 1).trim().replace(/^url\s*:\s*/i, '');
      if (!url) return label;
      const abs = /^https?:\/\//i.test(url) ? url : `${CABINET_ORIGIN}${url.startsWith('/') ? '' : '/'}${url}`;
      return label && label !== abs ? `${label}: ${abs}` : abs;
    }
    default:
      return '';
  }
}

/** Строка истории бота (tg_bot_messages): текст, картинки и имена файлов хода. */
export function relayHistoryText(parts: RelayReplyParts, files: Array<{ name: string }>): string {
  return [parts.text, ...parts.images.map((u) => `🖼 ${u}`), ...files.map((f) => `📎 ${f.name}`)]
    .filter(Boolean)
    .join('\n');
}
