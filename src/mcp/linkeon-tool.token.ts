import * as jwt from 'jsonwebtoken';
import { CHANNEL_TOOL_TOKEN_TTL_SECONDS } from '../common/relay-budget';

/**
 * Токен хода для инструментов Linkeon (mcp__linkeon__*: картинки, баннеры,
 * видео, озвучка, рутины, календарь, бодиграф). Спека:
 * docs/superpowers/specs/2026-10-26-mcp-turn-token-design.md.
 *
 * Бэк выпускает его на каждый ход и отдаёт релею (src/chat/linkeon-relay-fields.ts);
 * релей кладёт его в заголовок сервера linkeon, точка /webhook/mcp/linkeon
 * берёт пользователя из подписи. Модель токена не видит и пользователя в
 * аргументах больше не пишет.
 *
 * Свой тип, а не 'access': токен живёт на релее в файле конфига хода, то есть
 * за нашим периметром, и не должен открывать ни одной защищённой ручки —
 * JwtGuard требует type='access' (src/common/guards/jwt.guard.ts). По образцу
 * src/products/product-tool.token.ts; чистые функции по той же причине.
 */
export const LINKEON_TOOL_TOKEN_TYPE = 'linkeon-tool';

/**
 * Канал хода и права (спека 2026-12-25-tg-bot-via-relay, раздел 3). Едут в
 * подписи по той же причине, что пользователь: поле запроса пишет модель.
 *   channel — web (по умолчанию) | telegram;
 *   scope   — full (по умолчанию у веба) | guest: без личных инструментов
 *             владельца — ход Telegram, где пишет не владелец или в чате есть
 *             посторонние. У telegram права задаются только явно.
 * Значения по умолчанию в подпись не пишутся: токен без полей — прежний.
 */
const CHANNELS = ['web', 'telegram'] as const;
const SCOPES = ['full', 'guest'] as const;
export type LinkeonToolChannel = (typeof CHANNELS)[number];
export type LinkeonToolScope = (typeof SCOPES)[number];

// Проверка по списку, а не по ключам объекта: у объекта есть и унаследованные
// ключи (toString). Сужает тип — без any в результате verify.
const isChannel = (v: unknown): v is LinkeonToolChannel => (CHANNELS as readonly unknown[]).includes(v);
const isScope = (v: unknown): v is LinkeonToolScope => (SCOPES as readonly unknown[]).includes(v);

export interface LinkeonToolTokenOpts {
  channel?: LinkeonToolChannel;
  scope?: LinkeonToolScope;
  /** Метка хода чата (uuid) — см. LinkeonToolClaims.turn. */
  turn?: string;
}

export interface LinkeonToolClaims {
  userId: string;
  channel: LinkeonToolChannel;
  scope: LinkeonToolScope;
  /**
   * Метка хода, в котором выпущен токен: generate_video пишет её в
   * video_jobs.chat_turn_id, и ход Telegram находит свои ролики по ней, а не
   * по владельцу и времени (задача 23 плана tg-bot-via-relay). null — у веба
   * и у старых токенов.
   */
  turn: string | null;
}

// Формат метки — как TURN_RE в src/products/product-tool.token.ts: ход
// Telegram кладёт в оба токена одну и ту же метку.
const TURN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Сколько живёт токен — по каналу. Токен выпускается только для релея
 * (linkeon-relay-fields.ts; локальный CLI бота его не получает) и уходит за
 * периметр, поэтому срок — чуть дольше хода и заметно короче суток.
 *   • web: ход ограничен ~13 минутами (таймаут 600 с плюс шлагбаум выката
 *     ~150 с) — 30 минут, токен побайтно прежний.
 *   • telegram: ход через релей (ChatService.runChannelTurn) идёт до
 *     CHANNEL_TURN_DEADLINE_MS — 28 минут. Срок — потолок хода и 5 минут
 *     сверху (relay-budget.ts): токен выпускается до хода, и истёкший раньше
 *     хода отнял бы у долгого хода инструменты в самом конце.
 */
const TTL_SECONDS: Record<LinkeonToolChannel, number> = {
  web: 30 * 60,
  telegram: CHANNEL_TOOL_TOKEN_TTL_SECONDS,
};

function secret(): string {
  return process.env.JWT_SECRET || 'default_secret_change_me';
}

/** Прежний секрет на время его смены — как в JwtService. */
function previousSecret(): string | null {
  return process.env.JWT_SECRET_PREVIOUS || null;
}

export function signLinkeonToolToken(userId: string, opts: LinkeonToolTokenOpts = {}): string {
  if (!userId || typeof userId !== 'string') {
    throw new Error('Токен хода без пользователя не выпускается');
  }
  const channel: unknown = opts.channel ?? 'web';
  // Незнакомый канал — отказ: подписать его могли бы только по ошибке в коде, а
  // на разборе такой токен всё равно не примут.
  if (!isChannel(channel)) throw new Error(`Неизвестный канал: ${String(channel)}`);
  if (opts.scope != null && !isScope(opts.scope)) throw new Error(`Неизвестные права: ${String(opts.scope)}`);
  // Путь Telegram, забывший opts.scope, молча получил бы полные права — отказ.
  if (channel === 'telegram' && opts.scope == null) {
    throw new Error('Для канала telegram права задаются явно');
  }
  // Кривая метка при выпуске — ошибка в коде; при разборе она токен не
  // роняет (см. verify), как у токена продуктов.
  if (opts.turn !== undefined && !TURN_RE.test(opts.turn)) throw new Error('Метка хода — не uuid');
  const payload: Record<string, string> = { userId, type: LINKEON_TOOL_TOKEN_TYPE };
  if (channel !== 'web') payload.channel = channel;
  if (opts.scope === 'guest') payload.scope = 'guest';
  // Последним и только при метке: токен без неё побайтно прежний.
  if (opts.turn !== undefined) payload.turn = opts.turn;
  return jwt.sign(payload, secret(), { expiresIn: TTL_SECONDS[channel] });
}

/** Пользователь, канал, права и метка хода из подписи — или исключение: звать инструмент нечем. */
export function verifyLinkeonToolToken(token: string): LinkeonToolClaims {
  let payload: any;
  try {
    payload = jwt.verify(token, secret());
  } catch (e) {
    // Токен, выпущенный до смены секрета, доживает свой срок; просроченный — нет.
    const prev = previousSecret();
    if (!prev || e instanceof jwt.TokenExpiredError) throw e;
    payload = jwt.verify(token, prev);
  }
  if (payload?.type !== LINKEON_TOOL_TOKEN_TYPE) {
    throw new Error(`Неверный тип токена: ${payload?.type}`);
  }
  const userId = payload?.userId;
  if (!userId || typeof userId !== 'string') {
    throw new Error('В токене нет пользователя');
  }
  // Незнакомое значение подписать могли только мы сами — это ошибка в коде: отказ.
  const channel: unknown = payload.channel ?? 'web';
  if (!isChannel(channel)) throw new Error(`Неизвестный канал в токене: ${String(channel)}`);
  const scope: unknown = payload.scope ?? 'full';
  if (!isScope(scope)) throw new Error(`Неизвестные права в токене: ${String(scope)}`);
  // Кривую метку подписать могли только вручную нашим секретом: токен не
  // отвергаем, метка просто не найдёт ни одного ролика (как у продуктов).
  const turn = typeof payload.turn === 'string' && TURN_RE.test(payload.turn) ? payload.turn : null;
  return { userId, channel, scope, turn };
}
