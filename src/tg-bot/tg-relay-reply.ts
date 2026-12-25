/**
 * Ответ ассистента релея → то, что уходит в Telegram (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 2). Промпт релея написан под
 * веб: разметка, картинки `![](адрес)`, метки `[VIDEO_JOB:…]`. Бот шлёт
 * простой текст, картинки — фото.
 *
 * Метки видео только вырезаются: generate_video запрещает модели их писать,
 * и в тексте они бывают, только когда модель копирует их из общей с вебом
 * истории лички, — бот прислал бы старый ролик ещё раз. Видео хода берёт
 * runChannelTurn из video_jobs (ChannelTurnResult.videoJobIds), как веб.
 */

const IMAGE_RE = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
const VIDEO_JOB_RE = /\[VIDEO_JOB:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]/gi;
/** Метки, которые веб рисует карточками; их инструменты в Telegram на этапе 1 выключены. */
const WEB_MARKER_RE = /\[CALENDAR_PROPOSAL:[^\]]*\]/gi;
const TABLE_RULE_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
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

export function splitRelayReply(raw: string): RelayReplyParts {
  const images: string[] = [];
  let text = raw.replace(IMAGE_RE, (_m, url: string) => {
    if (!images.includes(url)) images.push(url);
    return '';
  });
  text = text.replace(VIDEO_JOB_RE, '');
  text = text.replace(WEB_MARKER_RE, '');
  return { text: markdownToTelegramText(text), images };
}

/**
 * Markdown веба → простой текст. Бот шлёт без parse_mode: значки разметки
 * остались бы в сообщении как есть. Подчёркивания внутри слов не трогаем — они
 * бывают в именах файлов и адресах. Инлайн-код уходит в заглушки до разбора
 * строки и возвращается в конце как есть: формула `=B2*C2*D2` — не курсив.
 */
export function markdownToTelegramText(md: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const raw of md.replace(/\r\n/g, '\n').replace(CODE_MARKS_RE, '').split('\n')) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }
    if (TABLE_RULE_RE.test(raw)) continue;
    const codes: string[] = [];
    let line = raw.replace(/`([^`]+)`/g, (_m, c: string) => `${CODE_OPEN}${codes.push(c) - 1}${CODE_CLOSE}`);
    if (TABLE_ROW_RE.test(line)) {
      line = line.trim().replace(/^\|/, '').replace(/\|$/, '')
        .split('|').map((c) => c.trim()).filter(Boolean).join(' — ');
    }
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    line = line.replace(/^(\s*)[-*+]\s+/, '$1• ');
    line = line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, t: string, u: string) => (t.trim() === u ? u : `${t}: ${u}`));
    line = line.replace(/\*\*([^*]+)\*\*/g, '$1');
    line = line.replace(STAR_ITALIC_RE, '$1$2');
    // Курсив `_…_` — так релей помечает служебные реплики: `_(Ответила запасная
    // модель.)_`. Только на границах слов, чтобы my_plan_v2.xlsx остался целым.
    line = line.replace(/(^|\s)_([^_\n]+?)_(?=$|\s|[.,!?:;)])/g, '$1$2');
    line = line.replace(CODE_SLOT_RE, (_m, i: string) => codes[Number(i)]);
    out.push(line.replace(/\s+$/, ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Строка истории бота (tg_bot_messages): текст, картинки и имена файлов хода. */
export function relayHistoryText(parts: RelayReplyParts, files: Array<{ name: string }>): string {
  return [parts.text, ...parts.images.map((u) => `🖼 ${u}`), ...files.map((f) => `📎 ${f.name}`)]
    .filter(Boolean)
    .join('\n');
}
