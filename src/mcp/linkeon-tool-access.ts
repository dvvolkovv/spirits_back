import { LinkeonToolClaims } from './linkeon-tool.token';

/**
 * Что можно ходу по каналу и правам токена (спека
 * 2026-12-25-tg-bot-via-relay-design.md, раздел 3). Запрет — здесь, на бэке:
 * промпт можно уговорить, подпись токена — нет.
 */

/** Личное хозяйство владельца: его расписание, календарь, черновики рекламы. */
export const PERSONAL_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'manage_routine',
  'propose_calendar_event',
  'read_calendar',
  'manage_ad_draft',
]);

/**
 * В Telegram — этап 2: событию календаря нужны кнопки подтверждения, рутине —
 * доставка в Telegram-чат (сейчас только веб и push).
 */
export const TELEGRAM_STAGE2_LINKEON_TOOLS: ReadonlySet<string> = new Set([
  'manage_routine',
  'propose_calendar_event',
]);

export const GUEST_DENIAL =
  'Этот инструмент доступен только владельцу бота в его личном разговоре. Ответь без него.';
export const TELEGRAM_STAGE2_DENIAL =
  'В Telegram этот инструмент пока недоступен — он есть в веб-чате Linkeon (my.linkeon.io). Предложи человеку сделать это там.';

/** Текст отказа для модели или null, если инструмент этому ходу можно. */
export function linkeonToolDenial(name: string, claims: Pick<LinkeonToolClaims, 'channel' | 'scope'>): string | null {
  if (claims.scope === 'guest' && PERSONAL_LINKEON_TOOLS.has(name)) return GUEST_DENIAL;
  if (claims.channel === 'telegram' && TELEGRAM_STAGE2_LINKEON_TOOLS.has(name)) return TELEGRAM_STAGE2_DENIAL;
  return null;
}
