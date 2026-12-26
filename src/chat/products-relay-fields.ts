import { ProductToolChannel, ProductToolTokenOpts, signProductToolToken } from '../products/product-tool.token';
import { CHANNEL_TOOL_TOKEN_TTL_SECONDS } from '../common/relay-budget';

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
 * channel — канал хода в подписи (он же product_turns.channel). По умолчанию
 * web; ход Telegram через релей (спека 2026-12-25-tg-bot-via-relay) передаёт
 * 'telegram'.
 *
 * Срок — по ходу на релее (ttlSeconds): токен уходит за периметр, поэтому
 * чуть дольше хода и не дольше. Веб — 30 минут: ход ограничен ~13 минутами
 * (таймаут 600 с плюс шлагбаум выката ~150 с). Telegram — потолок хода канала
 * (CHANNEL_TURN_DEADLINE_MS, 28 минут) и 5 минут сверху: токен выпускается до
 * хода, и истёкший раньше хода отнял бы у долгого хода инструмент в самом
 * конце. Потолок канала в product-tool.token.ts (2 часа —
 * для локального CLI бота, products-cli-tool.ts, где токен сервер не
 * покидает) выше, Math.min там его не срезает.
 */
const RELAY_TOKEN_TTL_SECONDS: Record<ProductToolChannel, number> = {
  web: 30 * 60,
  telegram: CHANNEL_TOOL_TOKEN_TTL_SECONDS,
};

export function productsRelayFields(
  userId: string,
  opts: ProductToolTokenOpts = {},
  channel: ProductToolChannel = 'web',
): { products_token: string; products_mcp_url: string } {
  const base = (process.env.BACKEND_URL || 'https://my.linkeon.io').replace(/\/$/, '');
  return {
    // Незнакомый канал — undefined: signProductToolToken откажет по своему списку каналов.
    products_token: signProductToolToken(userId, channel, { ...opts, ttlSeconds: RELAY_TOKEN_TTL_SECONDS[channel] }),
    products_mcp_url: `${base}/webhook/mcp/products`,
  };
}
