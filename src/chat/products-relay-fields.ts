import { ProductToolChannel, ProductToolTokenOpts, signProductToolToken } from '../products/product-tool.token';

/**
 * Поля, которыми бэкенд передаёт релею доступ к инструменту продуктов.
 *
 * Чистая функция, а не метод сервиса: конструктор ChatService уже на 26
 * зависимостей, половина из них @Optional — ещё одна необязательная молча
 * выключила бы инструмент при ошибке в модуле.
 *
 * Адрес — `/webhook/mcp/products`, а не `/mcp/products`: исключение глобального
 * префикса в main.ts покрывает точный путь `mcp`, но не его подпути. Измерено
 * живым приложением; на тестовом стенде вдобавок нет блока `location /mcp` в
 * nginx, и `/mcp/products` вернул бы там 200 с HTML.
 *
 * Шлётся ВСЕГДА, всем ассистентам. У пользователя без продуктов инструмент
 * честно ответит «нет ни одного» — это дешевле, чем запрос в базу на каждом
 * ходе ради того, чтобы иногда не показать инструмент.
 *
 * opts — язык, клиент и вид ассистента для справки (platform-kb) и метка хода
 * (opts.turn — по ней чат забирает карточки продуктов): едут в подписи токена.
 *
 * channel — канал хода в подписи (он же product_turns.channel и срок токена).
 * По умолчанию web; ход Telegram через релей (спека 2026-12-25-tg-bot-via-relay)
 * передаёт 'telegram'.
 */
export function productsRelayFields(
  userId: string,
  opts: ProductToolTokenOpts = {},
  channel: ProductToolChannel = 'web',
): { products_token: string; products_mcp_url: string } {
  const base = (process.env.BACKEND_URL || 'https://my.linkeon.io').replace(/\/$/, '');
  return {
    products_token: signProductToolToken(userId, channel, opts),
    products_mcp_url: `${base}/webhook/mcp/products`,
  };
}
