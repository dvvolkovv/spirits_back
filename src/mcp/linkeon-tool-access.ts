import { LinkeonToolClaims } from './linkeon-tool.token';

/**
 * Что можно ходу по каналу и правам токена (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 3). Запрет — здесь, на бэке:
 * промпт можно уговорить, подпись токена — нет.
 */

/**
 * Личное хозяйство владельца: его расписание, календарь, черновики рекламы.
 * Гостю они закрыты тем, что их нет в GUEST_LINKEON_TOOLS; здесь — запись
 * решения, по которой сторож проверяет, что учтён каждый инструмент.
 */
export const PERSONAL_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'manage_routine',
  'propose_calendar_event',
  'read_calendar',
  'manage_ad_draft',
]);

/**
 * Что можно постороннему (scope=guest): платные инструменты списываются с
 * владельца — как сейчас маркеры картинок и видео. Белый список, а не «всё,
 * кроме личного»: новый или переименованный инструмент без решения о гостях
 * не должен сам открыться посторонним. Каждое имя CHAT_TOOLS обязано лежать
 * ровно в одном из двух списков — сторож linkeon-tool-access.spec.ts не
 * пропустит инструмент, о котором не решили.
 */
export const GUEST_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'generate_image',
  'generate_banner',
  'edit_image',
  'compose_image',
  'upscale_image',
  'generate_video',
  'generate_speech',
  'calculate_human_design',
]);

/**
 * В Telegram — этап 2. Событию календаря нужны кнопки подтверждения: открывает
 * переключатель tg_bot_settings.tg_calendar_mode. Рутине — доставка в
 * Telegram-чат (сейчас только веб и push), до неё закрыта всегда.
 */
export const TELEGRAM_STAGE2_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'manage_routine',
  'propose_calendar_event',
]);

export const GUEST_DENIAL =
  'Этот инструмент доступен только владельцу бота. Ответь без него.';
export const TELEGRAM_STAGE2_DENIAL =
  'В Telegram этот инструмент пока недоступен — он есть в веб-чате Linkeon (my.linkeon.io). Предложи человеку сделать это там.';

/**
 * Текст отказа для модели или null, если инструмент этому ходу можно.
 * telegramCalendar — карточки событий в Telegram включены.
 */
export function linkeonToolDenial(
  name: string,
  claims: Pick<LinkeonToolClaims, 'channel' | 'scope'>,
  opts: { telegramCalendar?: boolean } = {},
): string | null {
  if (claims.scope === 'guest' && !GUEST_LINKEON_TOOLS.has(name)) return GUEST_DENIAL;
  if (claims.channel === 'telegram' && TELEGRAM_STAGE2_LINKEON_TOOLS.has(name)) {
    return name === 'propose_calendar_event' && opts.telegramCalendar ? null : TELEGRAM_STAGE2_DENIAL;
  }
  return null;
}
