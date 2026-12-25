import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { relayAuthHeaders } from './relay-auth';
import { PgService } from '../common/services/pg.service';
import { Neo4jService } from '../neo4j/neo4j.service';
import { ChatToolsService } from './chat-tools';
import { ClaudeCliService } from '../common/services/claude-cli.service';
import { TasksService } from '../tasks/tasks.service';
import { EventsService } from '../events/events.service';
import { TalerIdOauthService } from '../talerid/talerid-oauth.service';
import { LanguageService, LANGUAGE_REPLY_LINE, DEFAULT_LANGUAGE } from '../common/services/language.service';
import { parseMeetingLink } from '../meeting/meeting-link';
import { RoomService } from '../meeting/room.service';
import { buildMeetingCard } from './meeting-card';
import { bridgeConfigured } from '../meeting/attendee.client';
import { IntegrationFlagsService } from '../integrations/integration-flags.service';
import { TalerIdRoomClient } from '../meeting/talerid-room.client';
import { RESPONSE_STYLE_RULE } from './response-style';
import { ANSWER_FIRST_RULE } from './answer-first-rule';
import { MEETING_HONESTY_RULE } from './meeting-honesty';
import { INTERRUPTED_TURN_NOTE, relayUndeliveredNote, RelayCarry } from './interrupted-turn';
import { postRelayWithDrainRetry, RELAY_DRAIN_DELAYS_MS, DrainRetryOpts, RelayDrainingError, logRelayDrainOutcome } from './relay-drain-retry';
import { BlockJoiner } from './block-separator';
import { noTokensMessage, NoTokensOpts } from './no-tokens-message';
import { legacyGreetingReply } from './legacy-greeting';
import { CRISIS_RULE } from './crisis-rule';
import { loadCoworkers } from './coworkers';
import { colleaguesRule } from './colleagues-rule';
import { customAssistantHelpLine, platformGuide, TOOLS_LIST_NOTE } from './platform-guide';
import { clientKind } from './client-kind';
import { ClientUi, NO_CLIENT_UI } from './client-ui';
import { ClientPing, startClientPing } from './client-ping';
import { toActivity } from './activity-map';
import { ASK_RULE } from './ask-rule';
import { WORK_RULES } from './work-rules';
import { resultRules } from './result-rules';
import { DIALOG_RULES } from './dialog-rules';
import { FallbackTurnCap, capFallbackCharge } from './fallback-turn-cap';
import { chatFailureText } from './chat-failure-texts';
import { BillingDecision, TurnDelivery, billingDecision } from './partial-billing';
import { relaySessionKey } from './relay-session';
import { afterReset } from './context-reset/after-reset';
import { ChatContextResetService } from './context-reset/context-reset.service';
import { productsRelayFields } from './products-relay-fields';
import { LinkeonRelayFields, appendLinkeonFields, linkeonRelayFields, relayFsKey } from './linkeon-relay-fields';
import { verifyLinkeonToolToken } from '../mcp/linkeon-tool.token';
import { FIND_FILES_CLI_PROMPT, FIND_FILES_CLI_TOOL_NAME, LINKEON_HELP_CLI_TOOL_NAME, NOTE_FILE_CLI_PROMPT, NOTE_FILE_CLI_TOOL_NAME, OPEN_PAGE_CLI_PROMPT, OPEN_PAGE_CLI_TOOL_NAME, REPORT_PROBLEM_CLI_TOOL_NAME, productsCliMcp } from '../products/products-cli-tool';
import { ProductActionsService } from '../products/product-actions.service';
import { productActionTail, stripProductActionBlocks } from '../products/product-action-tail';
import { ChatFileStore, PERSIST_TURN_BUDGET_MS } from './chat-files/chat-file-store';
import { RelayOutputFile, collectOutputFiles, outputFileLines, storeRelayLinks } from './chat-files/relay-links';
import { relayFilesPrefix } from './chat-files/file-meta';
import { RelayStreamCollector } from './relay-stream-collector';
import { ChatUploadsService } from './chat-uploads/chat-uploads.service';
import { errKind } from './chat-uploads/err-kind';
import { BalanceContextService } from '../tokens/balance-context.service';
import { BusinessProfileService } from '../business-profile/business-profile.service';
import { CostGrowthService } from '../cost-growth/cost-growth.service';
import { LlmProvider, UserLlmProviderService } from '../common/services/user-llm-provider.service';
import { RedisService } from '../common/services/redis.service';
import { dropGuestCarry, peekGuestCarry } from '../guest-trial/guest-carry';
import { GUEST_CARRY_READ_TIMEOUT_MS } from '../guest-trial/guest-trial.types';
import { withTimeout } from '../common/with-timeout';
import { cliProviderOption, readDoneProvider, relayProviderFields, resolveAnswerProvider } from './answer-provider';
import axios from 'axios';
import { Request, Response } from 'express';
import { SEAT_TOKENS_PER_USD } from '../common/billing-rates';
import { CHAT_MODEL, PROBE_MODEL } from '../common/chat-model';
import { sendTelegramAlert } from '../common/telegram-alert';
import { RELAY_TURN_BUDGET_MS } from '../common/relay-budget';
import { neutralizeAtMentions } from '../common/agent-guards';
import { automaticProfilingAllowed } from '../privacy/profile-privacy';
import {
  RelayProfilingBlocks,
  relayProfilingInsertion,
  relaySessionForProfiling,
  stripRelayProfilingBlocks,
} from './relay-prompt-privacy';
// Agent server at r.linkeon.io (remote Claude Code)

export interface UploadHandoff {
  baseSessionId: string;
  sessionId: string;
  systemPrompt: string;
  history: string;
  /**
   * Память загрузок сессии (spec 2026-11-13-chat-upload-memory): имена и
   * короткоживущие подписанные ссылки прошлых исходников. Контроллер клеит её
   * в начало тела реплики. ТОЛЬКО пер-ходовая часть, не systemPrompt: подписи
   * чеканятся заново каждый ход и сломали бы кэш системного промпта на релее.
   */
  uploadContext?: string;
  products: { products_token: string; products_mcp_url: string };
  linkeon: LinkeonRelayFields;
  profilingBlocks: RelayProfilingBlocks;
  /** Язык человека — для текстов сбоев хода с файлом (chat-failure-texts.ts). */
  userLanguage: string;
}

/** Файл в папке сессии, как его отдаёт relay (`GET /session/:sid/files`). */
export interface SessionFile { name: string; url: string }

/**
 * Сырой расход хода, как его присылает file-agent в событии `done`.
 * Записи в кэш разделены по TTL: 5 минут стоят 1.25x input, час — 2x,
 * складывать их в одно число нельзя.
 */
export interface SdkUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  webSearch: number;
  webFetch: number;
}

/**
 * Чем ход объясняет своё списание. Едет в token_consumption_tasks.metadata,
 * оттуда TokenAccountingService переносит в token_transactions рядом с
 * человекочитаемым description.
 *
 * `source` тут важнее суммы: `usage` при низком покрытии означает, что
 * взвешенный расчёт хода не видел (был фан-аут субагентов) и сумма пришла от
 * costUsd — именно так набежали 862 673 токена 2026-08-10.
 */
export interface ChargeFacts {
  costUsd: number;
  /** Стоимость ЭТОГО хода по счёту CLI; null — релей её не прислал. */
  turnCostUsd?: number | null;
  source: 'usage' | 'cost' | 'length';
  /**
   * При source=usage — что легло в основу: счёт CLI, страховка или формула.
   * `floor` в истории списаний — ход, где релей прислал подозрительно мало.
   */
  taken?: ChargeTaken;
  durationMs: number;
  replyChars: number;
  /**
   * Списано за оборванный ход — причина обрыва из done.failReason
   * (partial-billing.ts, решение владельца 17.11.2026). Нет поля — обычный ход.
   */
  partial?: string;
}

/**
 * turn — счёт CLI за ход, floor — страховка (доля формулы), usage — формула
 * целиком, cap — аварийный ход, опущенный до потолка (fallback-turn-cap.ts).
 */
export type ChargeTaken = 'turn' | 'floor' | 'usage' | 'cap';

/** Расчёт списания за ход SDK-пути (см. ChatService.computeSdkCharge). */
export interface SdkCharge {
  tokens: number;
  /** Сколько долларов легло в основу списания. */
  usd: number;
  source: 'usage' | 'cost' | 'length';
  /** Расклад для лога и алертов: weighted=… implied=$… ход=$… взято=… */
  note: string;
  /** Только при source=usage. */
  taken?: ChargeTaken;
  /** Только при source=usage: формула (взвешенное + поиски) и счёт CLI за ход, $. */
  formulaUsd?: number;
  turnUsd?: number | null;
}

/**
 * Стоимость хода по счёту CLI из событий `done` релея. Self-heal может дёрнуть
 * релей за ход дважды, оба прогона оплачены — стоимости складываются, как и usage.
 *
 * Хоть один `done` пришёл без числа (релей старой сборки, не прочитался
 * транскрипт) — стоимость неизвестна для всего хода, и это необратимо. Usage
 * сложен по обоим прогонам, а сумма стоимостей покрывала бы только один:
 * сравнивать её со страховкой от полной формулы нельзя, ход недосчитался бы.
 * Списание тогда идёт по формуле из usage (см. computeSdkCharge).
 */
export class RelayTurnCost {
  private sum = 0;
  private seen = false;
  private unknown = false;

  add(ev: any): void {
    const v = ev?.turnCostUsd;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      this.sum += v;
      this.seen = true;
    } else {
      this.unknown = true;
    }
  }

  /** Сумма по всем `done` хода; null — хоть один пришёл без неё или не пришло ни одного. */
  get usd(): number | null {
    return this.seen && !this.unknown ? this.sum : null;
  }
}

/**
 * Как `taken` пишется в раскладе хода: по `взято=ход|пол|usage` разбирают
 * pm2-логи. computeSdkCharge `cap` не выбирает — потолок кладётся поверх его
 * расклада (capFallbackCharge), но запись нужна для полноты Record.
 */
const TAKEN_NOTE: Record<ChargeTaken, string> = { turn: 'ход', floor: 'пол', usage: 'usage', cap: 'потолок' };

/** Страховка по умолчанию — почему 0.15, сказано в computeSdkCharge. */
const DEFAULT_TURN_COST_FLOOR = 0.15;

/**
 * Доля формулы, ниже которой ход по счёту CLI не списывается
 * (`SDK_TURN_COST_FLOOR`). Осмысленна только в (0, 1]: ноль и меньше снимают
 * страховку вовсе, больше единицы — списывают сверх формулы. Опечатка в .env не
 * должна делать ни того, ни другого, поэтому всё прочее — значение по умолчанию.
 */
function parseTurnCostFloor(raw: string | undefined): number {
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 && v <= 1 ? v : DEFAULT_TURN_COST_FLOOR;
}

/**
 * Ошибки апстрима, которые релей отдаёт как обычный текст ответа.
 *
 * Claude CLI при отвале подписки или протухшем OAuth печатает сообщение в
 * stdout и выходит. Для релея это просто текст, он передаёт его дальше как
 * ответ ассистента — с нулевым costUsd и без usage, потому что модель не
 * работала. 11.08.2026 такой ход четырём пользователям обошёлся в 288 токенов
 * каждому: сработал откат «длина × 2», и мы взяли деньги за чужую поломку.
 *
 * Строки английские и стабильные — это тексты CLI, не наши. Держим список
 * узким: задача отличить поломку от работы, а не угадывать все сбои.
 */
const UPSTREAM_ERROR_SIGNATURES = [
  'disabled claude subscription access',
  'oauth token has expired',
  'invalid api key',
  'claude code process exited',
  'credit balance is too low',
];

/**
 * Похож ли ответ на проброшенную ошибку апстрима, а не на работу ассистента.
 *
 * Порог длины обязателен: ассистента могут СПРОСИТЬ про такую ошибку, и его
 * разбор — полноценный ответ, за который списать надо. Пробросы короткие (на
 * проде 144 символа), разборы — в разы длиннее.
 */
export function isUpstreamErrorReply(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length > 400) return false;
  const low = trimmed.toLowerCase();
  return UPSTREAM_ERROR_SIGNATURES.some(sig => low.includes(sig));
}

/**
 * Дособирает ссылки на файлы, которые ассистент оформить не смог.
 *
 * Ассистенту инструкцией запрещено писать пути и URL: их подставляет
 * платформа. Но подставляет она только файлы, ИЗМЕНЁННЫЕ за текущий шаг —
 * relay сравнивает mtime с состоянием на старте запроса. На многошаговой
 * работе это теряет результат: ролики пишутся на одних шагах, итоговый
 * отчёт собирается на последнем, и к нему не прикладывается ничего, хотя
 * файлы лежат целые.
 *
 * Оставшись без механизма, ассистент выкручивается — и каждый раз
 * по-разному. Наблюдались три формы, все три и обрабатываем:
 *  1. пустые скобки `[Скачать отчёт.pdf]()`;
 *  2. адрес в блоке кода — внутри ``` разметка не работает, кликнуть нельзя;
 *  3. адрес голым текстом — этот фронт подсвечивает сам, трогать не нужно.
 *
 * Возвращаем список готовых markdown-ссылок, которые вызывающий дописывает
 * в конец ответа. Полный список файлов сессии НЕ прикладываем: сессия живёт
 * неделями, файлов там десятки, и они начали бы липнуть к каждой реплике —
 * это уже случалось в бою и было откачено.
 */
export function resolveEmptyFileLinks(
  text: string,
  files: SessionFile[],
  agentUrl: string,
): string[] {
  const byName = new Map<string, string>();
  for (const f of files || []) {
    if (f?.name && f?.url) byName.set(String(f.name), String(f.url));
  }

  const out: string[] = [];
  const seen = new Set<string>();

  /** Уже кликабельно, если адрес стоит внутри `](...)`. */
  const isLinked = (url: string) =>
    new RegExp(`\\]\\(\\s*${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text);

  const push = (name: string, url: string) => {
    if (seen.has(url)) return;
    seen.add(url);
    out.push(`[Скачать ${name}](${url})`);
  };

  // 1. Пустые скобки: имя есть, адреса нет.
  if (byName.size > 0) {
    for (const m of text.matchAll(/\[([^\]]+)\]\(\s*\)/g)) {
      const label = String(m[1]);
      // Метка бывает «Скачать имя.pdf» и просто «имя.pdf» — берём последнее
      // слово, похожее на имя файла с расширением.
      const withExt = label.match(/([^\s/\\]+\.[A-Za-z0-9]{2,5})\s*$/);
      const name = withExt ? withExt[1] : label.trim();
      const rel = byName.get(name);
      if (rel) push(name, `${agentUrl}${rel}`);
    }
  }

  // 2. Готовый адрес в тексте, но не оформленный ссылкой. Чаще всего это
  //    блок кода: ассистент кладёт туда URL и просит «скопируй строку».
  const urlRe = new RegExp(
    `${agentUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/files/[^\\s\`'"<>)\\]]+`,
    'g',
  );
  for (const m of text.matchAll(urlRe)) {
    const url = String(m[0]);
    if (isLinked(url)) continue; // уже кликабельно — второй раз не надо
    const name = decodeURIComponent(url.split('/').pop() || '').trim();
    if (name) push(name, url);
  }

  return out;
}

/** Что ещё уходит релею в ответе ассистента вне чата (agentReply). */
export interface AgentReplyOpts {
  /**
   * Инструменты Linkeon (mcp__linkeon__*) от имени userId — токен хода и адрес
   * точки (linkeon-relay-fields.ts). По умолчанию — НЕТ (ревью 26.10.2026):
   * голосовые фоновые пути (итоги звонка, сжатие консультации, голосовая
   * заметка и документ) и проба качества ассистента об инструментах даже не
   * спрашивают, и получать от них токен ни к чему. Явно true — только там, где
   * ассистент реально может позвать инструмент: рутины, «Путь» и консультация
   * специалиста в звонке (не её сжатие, voice_condense).
   *
   * Папка хода по fs_key от этого флага не зависит: fs_key уходит всегда
   * (спека 2026-11-02-pii-out-of-prompts-design.md, п. 3).
   */
  linkeonTools?: boolean;
  descriptionOverride?: string;
  systemPromptOverride?: string;
  testLanguage?: string;
  includeUserContext?: boolean;
  testMode?: boolean;
  billingContext?: string;
  /**
   * Своё расписание повторов под шлагбаумом выката релея (relay-drain-retry.ts)
   * для этого вызова. `[]` — не ждать: на первом 502/503 сразу
   * RelayDrainingError(superseded = false). По умолчанию — расписание сервиса
   * (relayDrainDelaysMs). Нужно вызовам под собственным коротким таймаутом:
   * withTimeout ход не отменяет, и без своего бюджета брошенный ход после
   * выката всё равно сходил бы в модель.
   */
  relayDrainDelaysMs?: readonly number[];
}

export interface AgentReplyOutcome {
  text: string;
  failed: boolean;
  failReason?: string;
}

export interface ChargedAgentReply extends AgentReplyOutcome {
  tokens: number;
  costUsd: number;
  charge: SdkCharge;
  durationMs: number;
}

/** Файл, который внешний канал отдаёт в ход релея (multipart-поле `files`). */
export interface ChannelTurnFile {
  name: string;
  buffer: Buffer;
  contentType: string;
}

/**
 * Ход релея для внешнего канала (Telegram) — ChatService.runChannelTurn.
 * Спека 2026-12-25-tg-bot-via-relay-design.md, разделы 1 и 1а.
 */
export interface ChannelTurnParams {
  /** Кто платит и от чьего имени инструменты — владелец бота. */
  userId: string;
  /** Ключ сессии релея, уже готовый: личка — из buildUploadHandoff, группа — свой. */
  relaySid: string;
  /**
   * Общий с вебом разговор (личка): ход встаёт в учёт кабинета этой пары
   * (activeTurns) — открытая вкладка показывает «ассистент работает» и
   * придерживает новое сообщение, а не обрывает ход. id в форме веб-чата —
   * число строкой или `custom:<id>`, не имя ассистента: иначе ключ кабинета
   * `${userId}_${assistantId}` не совпадёт с вебовским.
   */
  conversationAssistantId?: string;
  systemPrompt: string;
  /** Хвост переписки — релей вставит его только при холодном старте сессии. */
  history?: string;
  message: string;
  files?: ChannelTurnFile[];
  products?: { products_token: string; products_mcp_url: string };
  linkeon: LinkeonRelayFields;
  talerid?: { token: string; mcpUrl: string } | null;
  /**
   * Модель хода — route.provider из resolveAnswerProvider, выбранный
   * вызывающим ДО последней проверки согласия на профиль
   * (finalizeUploadHandoffForDispatch): та обязана быть последним await перед
   * отправкой формы, как в agentReply и uploadAndChat, а выбор модели — запрос
   * в базу. Личка, где эта проверка есть, передаёт поле обязательно. Не задано
   * (группа: проверки согласия нет) — runChannelTurn выбирает модель сам.
   */
  provider?: LlmProvider;
  /** Шаг работы — для статуса в чате: имя инструмента и, если релей прислал, его обрезанные аргументы. */
  onTool?: (tool: string, input?: string) => void;
  /** Метка строки billing[…] в журнале. */
  billingContext: string;
  /** Ассистент — для алерта страховки списания. */
  alertAssistantId: string;
}

export interface ChannelTurnResult {
  text: string;
  failed: boolean;
  failReason?: string;
  /** Стоимость хода в токенах — та же формула, что у веб-хода. 0 у упавшего хода. */
  tokens: number;
  /** Сколько долларов легло в основу списания (SdkCharge.usd). 0 у упавшего хода. */
  usd: number;
  /** Файлы хода: адрес — копия в нашем хранилище, а если копия не вышла — релей. */
  files: Array<{ name: string; url: string }>;
  /**
   * Задания видео этого хода (video_jobs.chat_turn_id = метка хода из токена
   * linkeon.linkeon_token) — их доставляет очередь бота. Меткам [VIDEO_JOB:…]
   * в тексте не верим. Есть и у упавшего хода: ролик оплачен при создании
   * задания и рендерится. Пусто, если в токене нет метки (веб, гость), и при
   * шлагбауме выката.
   */
  videoJobIds: string[];
  durationMs: number;
}

/** Сколько фоновый ответ (рутина, «Путь») ждёт конца хода человека в той же
 * сессии релея, прежде чем честно пропуститься (waitForRelaySessionIdle). */
const ROUTINE_SESSION_WAIT_MS = 30 * 60 * 1000;

/**
 * Потолок хода внешнего канала (runChannelTurn) — от начала хода до конца
 * потока, ожидание релея под шлагбаумом выката тоже в счёт. Таймаут axios
 * после заголовков ответа не действует, а релей шлёт heartbeat раз в 30 с:
 * зависший на релее процесс держал бы ход вечно — чат бота под блокировкой,
 * activeStreams +1, вкладка веба показывает «ассистент работает». Законные
 * долгие ходы — юридические ассистенты — идут по 20–25 минут; 40 — с запасом.
 */
export const CHANNEL_TURN_DEADLINE_MS = 40 * 60 * 1000;

/**
 * Фоновый ответ пришёл, когда основная сессия релея занята ходом человека.
 * Вместо пре-эмпта — этот отказ; routine-push ловит его и откладывает доставку
 * (спека e777aa94: «откладывать до конца хода»).
 */
export class RelaySessionBusyError extends Error {
  constructor(public readonly relaySid: string) {
    // relaySid — в свойстве, не в тексте: в ключе сессии номер телефона, а
    // текст ошибки уходит в журналы.
    super('relay session busy');
    this.name = 'RelaySessionBusyError';
  }
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  // Множитель цены за текст для агентов, идущих через SDK-путь
  // (streamUniversalAgent → r.linkeon.io). Применяется только для текстовых
  // токенов; MCP-инструменты (картинки, видео) списываются их сервисами
  // независимо и НЕ умножаются здесь. Маша считается отдельно — через
  // total_cost_usd из ClaudeCliService.
  private readonly SDK_TEXT_MULTIPLIER = 2;

  // Курс перевода реальной стоимости хода в Linkeon-токены для SDK-пути.
  //
  // Курс общий для всех путей, которые едят ёмкость подписки Claude —
  // обоснование и оговорки в common/billing-rates.ts.
  private readonly TOKENS_PER_USD = SEAT_TOKENS_PER_USD;

  // Веса для перевода сырого usage во «взвешенные токены» — это отношения цен
  // Anthropic к цене input-токена. Ключевое свойство: у opus, sonnet и haiku
  // отношения ОДИНАКОВЫЕ (out = 5x in, cache_read = 0.1x, запись 5м = 1.25x,
  // запись 1ч = 2x), поэтому единица не зависит от того, какая модель отработала,
  // и не плывёт, когда Anthropic меняет абсолютные цены.
  //
  // Единица = «сколько стоила бы та же работа во входных токенах».
  private readonly W_INPUT = 1;
  private readonly W_CACHE_READ = 0.1;
  private readonly W_CACHE_WRITE_5M = 1.25;
  private readonly W_CACHE_WRITE_1H = 2;
  private readonly W_OUTPUT = 5;

  // Цена input-токена для формулы из usage — Opus 5, $5/MTok. Нужна только чтобы
  // перевести взвешенные единицы обратно в доллары и дальше в токены по единому
  // курсу TOKENS_PER_USD. Веб-чат с 23.09.2026 на claude-opus-5-5, которую CLI
  // считает дешевле, поэтому с 15.10 формула — только запасной путь и страховка
  // снизу (см. computeSdkCharge).
  private readonly SDK_INPUT_USD_PER_MTOK = Number(process.env.SDK_INPUT_USD_PER_MTOK || 5);

  // Серверный веб-поиск Anthropic — $10 за 1000 запросов. В токенах usage его
  // нет, поэтому к взвешенному он прибавляется отдельно по счётчику запросов.
  private readonly WEB_SEARCH_USD = 0.01;

  // Страховка снизу для хода, списанного по счёту CLI: не меньше этой доли
  // формулы из usage (см. computeSdkCharge). Решение владельца 15.10.2026 — 0.15.
  private readonly SDK_TURN_COST_FLOOR = parseTurnCostFloor(process.env.SDK_TURN_COST_FLOOR);

  // Порог алерта на дорогой ход, в СПИСАННЫХ с юзера токенах.
  //
  // Раньше считался в долларах нашей себестоимости ($5 → $1.5 с 30.08.2026).
  // На $1.5 алерт стал шумом: ход за $4.03 — это 18 114 токенов, для тяжёлых
  // агентных ходов (договор, финмодель, поиск тендеров) обычное дело. Решение
  // владельца 02.09.2026: мерить в токенах и будить от 30 тысяч.
  //
  // Размен осознанный. Долларовый порог не ехал при смене курса — токенный
  // поедет, зато он про то же число, которое видит юзер в своём балансе.
  // Прежний env SDK_ALERT_USD больше не читается.
  private readonly EXPENSIVE_TURN_ALERT_TOKENS = Number(process.env.SDK_ALERT_TOKENS || 30_000);

  // Алерт «Страховка списания» — не чаще раза в 6 часов на процесс (см.
  // alertTurnCostFloor). В памяти: ChatService — одиночка в едином PM2-процессе,
  // после рестарта первый же такой ход алертит снова — это и нужно.
  private readonly FLOOR_ALERT_EVERY_MS = 6 * 60 * 60 * 1000;
  private lastFloorAlertAt = 0;

  // Идемпотентность отправки: гасит дубли от повторных запросов (обрыв связи,
  // таймаут стрима, двойной тап) — второй идентичный запрос НЕ запускает агента
  // и НЕ списывает токены, пока первый «в полёте» или только что завершился.
  // In-memory (единый PM2-процесс). Инцидент 2026-07-12 (дубли картинок/текста).
  private readonly inflight = new Map<string, { state: 'running' | 'done'; ts: number }>();
  private readonly DEDUP_COOLDOWN_MS = 12000;
  private readonly DEDUP_RUNNING_TTL_MS = 600000; // страховка от «залипшего» running
  /**
   * Сколько ходов прямо сейчас в полёте. Считается отдельно от inflight-мапы:
   * у той TTL 10 минут (страховка дедупа), а ходы юридических ассистентов идут
   * по 20–25 минут — как раз те, которые нельзя рвать.
   *
   * Нужен деплою. 2026-08-10 в 20:22 выкат перезапустил процесс через 58 секунд
   * после того, как пользователь отправил сообщение: ход убило посреди стрима,
   * ответа не появилось вовсе (заглушка «попробуйте ещё раз» живёт в
   * persistResponse того же процесса), а релей ещё три минуты жёг токены в никуда.
   */
  private activeStreams = 0;

  /**
   * Живые ходы поимённо: `${userId}_${assistantId}` → метка хода (время
   * начала; при коллизии в ту же мс — время +1, см. openTurn). Только для
   * кабинета (GET /chat/active-turn, getActiveTurn/activeAssistantFor) — НЕ
   * для решения «пре-эмптит ли реплика ход на релее» (см. relayRunning ниже).
   *
   * Счётчика выше не хватает: он отвечает деплою на вопрос «можно ли сейчас
   * рестартовать», а фронту нужен другой — «идёт ли ход ИМЕННО у меня». Без
   * этого перезагрузка страницы посреди долгого ответа выглядит как зависший
   * чат: индикатор «печатает» жил только в памяти вкладки и после F5 исчезал,
   * ответ ещё считался, а пользователь видел тишину и слал «?» — и этим «?»
   * убивал собственный ход (релей пре-эмптит предыдущий процесс сессии).
   */
  private readonly activeTurns = new Map<string, number>();

  /**
   * Запрос хода к релею (человека или фонового) в полёте — по ключу сессии
   * (relaySid = relaySessionKey(...)), метка того же устройства, что у
   * activeTurns (openTurn/closeTurn), но другой ключ и другое назначение: по
   * этой карте решается, пре-эмптит ли входящая реплика чужой ход на релее
   * (interrupted-turn.ts), а не «идёт ли ход у пары» для кабинета.
   *
   * «В полёте» — шире, чем «процесс на релее прямо сейчас существует»: окно
   * открыто и до того, как сам HTTP-запрос дойдёт и релей поднимет процесс,
   * и во время паузы self-heal (800 мс между пустым прогоном и повтором) —
   * прежний процесс уже закрыл поток, следующего ещё нет, но повтор всё
   * равно уйдёт в ту же сессию и будет с ней конкурировать, если её к этому
   * моменту не перехватил настоящий новый ход (самоисцеление — ниже, в
   * streamUniversalAgent).
   *
   * activeTurns занят дольше: весь ход до ответа клиенту, включая
   * копирование файлов после ответа релея (flushFileLinks, до ~60 с) — релея
   * там уже нет, убивать нечего. Запись ответа в историю метку не держит ни
   * в одном пути: у релея (и у Маши) метка снимается в finally, когда
   * persistResponse (saveChatHistory) лишь поставлен в setImmediate; ход с
   * вложениями (ChatController.uploadAndChat) снимает её сразу после
   * res.end, до persistUploadTurn. relayRunning занят только пока длится сам
   * запрос к релею: открывается вокруг callUpstreamOnce
   * (и self-heal повтора), закрывается в finally ДО копирования. Ключ — сам
   * relaySid, а не userId_assistantId: изолированная сессия пинга и точка
   * «Чистого листа» входят в ключ (relay-session.ts), так что у пинга и
   * обычного хода той же пары, как и у ходов до и после точки, relaySid
   * разные, и прерывание одного не задевает другой (находки ревью Б2 Step 6).
   *
   * Фоновые ходы. agentReply (рутины, «Путь», план действий, итоги звонков,
   * проба качества) пишет в ТУ ЖЕ сессию релея, что и обычный чат. С 05.11
   * ход основной сессии берёт здесь свою метку и отказывается от занятой
   * сессии (RelaySessionBusyError) — так он не перебивает человека. Ход,
   * который ждёт релей за шлагбаумом выката (relay-drain-retry.ts), метку
   * сохраняет: следующее сообщение по-прежнему перебивает его, но вместо
   * «тот ход прерван» получает relayUndeliveredNote с текстом и файлами
   * ждущего — см. relayWaiting ниже. Фоновый ждущий ход (carry = null)
   * заметки не даёт: его промпт человек не писал. А пока фоновый ход ИДЁТ
   * (не ждёт), следующее сообщение человека по-прежнему получает «тот ход
   * прерван», хотя тот ход начинал не человек, — так было и раньше, принято.
   */
  private readonly relayRunning = new Map<string, number>();

  /**
   * Ход, который ждёт релей за шлагбаумом выката (relay-drain-retry.ts), — по
   * relaySid, с меткой того же хода, что в relayRunning. Ставится только в
   * onRetry, то есть после первого 502/503: пока идёт первая попытка и пока
   * читается поток, ход считается идущим, и следующее сообщение получает
   * «тот ход прерван». carry — текст и имена файлов ждущего хода человека;
   * у фонового хода (agentReply) — null: его промпт человек не писал.
   * Снимается в finally postRelayTurn — и при успехе, и при отказе.
   */
  private readonly relayWaiting = new Map<string, { mark: number; carry: RelayCarry | null }>();
  /** Расписание повторов под шлагбаумом; тесты подменяют. */
  relayDrainDelaysMs: readonly number[] = RELAY_DRAIN_DELAYS_MS;
  relayDrainSleep: ((ms: number) => Promise<void>) | undefined = undefined;

  markRelayWaiting(relaySid: string, mark: number, carry: RelayCarry | null): void {
    this.relayWaiting.set(relaySid, { mark, carry });
  }

  clearRelayWaiting(relaySid: string, mark: number): void {
    if (this.relayWaiting.get(relaySid)?.mark === mark) this.relayWaiting.delete(relaySid);
  }

  /**
   * Ждущие ходы, чей перенос новый ход уже забрал (relayCarryFor,
   * relayCarryNote, relayPendingNote), — ключ `${relaySid}#${mark}`: метки —
   * Date.now() и монотонны только внутри своей сессии. По этой отметке
   * перебитый ход знает, ушёл ли его текст с новым ходом (postRelayTurn).
   * Снимается в finally postRelayTurn вместе с relayWaiting.
   */
  private readonly relayCarryTaken = new Set<string>();

  /**
   * POST /chat к релею с повтором под шлагбаумом. Ход сдаётся как перебитый
   * (RelayDrainingError.superseded), как только метку его сессии забрал новый
   * ход и тот унёс его сообщение (relayCarryFor) — ход кончается молча.
   *
   * Окно гонки: новый ход мог прочитать состояние сессии ДО того, как этот
   * встал в ожидание (первый POST ещё в полёте, или новый ход начался посреди
   * него), — и переноса не получил. Тогда текст этого хода не ушёл ни к
   * модели, ни с новым ходом, и молча кончаться нельзя: до шлагбаума человек
   * хотя бы видел «Ошибка запуска». Такой ход сдаётся как «не доставлено»
   * (superseded = false) — веб и загрузка покажут заглушку «ассистент
   * обновляется — отправьте ещё раз» без списания. Фоновый ход (carry = null)
   * остаётся перебитым: agentReply превратит это в «сессия занята», и рутина
   * повторится.
   *
   * delaysMs — своё расписание вызова (AgentReplyOpts.relayDrainDelaysMs);
   * без него — расписание сервиса.
   */
  async postRelayTurn<T>(
    relaySid: string,
    mark: number,
    carry: RelayCarry | null,
    makePost: () => Promise<T>,
    delaysMs?: readonly number[],
  ): Promise<T> {
    const key = `${relaySid}#${mark}`;
    const opts: DrainRetryOpts = {
      delaysMs: delaysMs ?? this.relayDrainDelaysMs,
      sleep: this.relayDrainSleep,
      shouldStop: () => this.relayRunning.get(relaySid) !== mark,
      onRetry: (attempt, delayMs) => {
        this.markRelayWaiting(relaySid, mark, carry);
        // Без relaySid: в ключе сессии номер телефона (журналы — без номеров).
        this.logger.warn(`релей обновляется или недоступен — повтор ${attempt} через ${delayMs} мс`);
      },
    };
    try {
      return await postRelayWithDrainRetry(makePost, opts);
    } catch (e) {
      if (e instanceof RelayDrainingError && e.superseded && carry !== null && !this.relayCarryTaken.has(key)) {
        // lastRefusal — дальше, в журнал и телеметрию: выкат или авария релея.
        throw new RelayDrainingError(false, e.attempts, e.lastRefusal);
      }
      throw e;
    } finally {
      this.clearRelayWaiting(relaySid, mark);
      this.relayCarryTaken.delete(key);
    }
  }

  /**
   * carry ждущего хода — только если ждёт именно текущий ход сессии. Отдал
   * carry — отметил ход в relayCarryTaken: его текст теперь несёт новый ход.
   */
  private waitingCarry(relaySid: string): RelayCarry | null {
    const w = this.relayWaiting.get(relaySid);
    if (!w || !w.carry || w.mark !== this.relayRunning.get(relaySid)) return null;
    this.relayCarryTaken.add(`${relaySid}#${w.mark}`);
    return w.carry;
  }

  /** Своё сообщение хода плюс недошедшее ждущего — то, что новый ход несёт с собой. */
  relayCarryFor(relaySid: string, own: RelayCarry): RelayCarry {
    const c = this.waitingCarry(relaySid);
    if (!c) return own;
    return {
      message: [c.message, own.message].filter(Boolean).join('\n\n'),
      files: [...c.files, ...own.files],
    };
  }

  /** Заметка о недошедшем сообщении для загрузки (у неё нет «тот ход прерван»). */
  relayCarryNote(relaySid: string): string {
    const c = this.waitingCarry(relaySid);
    return c ? relayUndeliveredNote(c) : '';
  }

  /** Заметка текстовому ходу: «тот ход прерван», «не дошло» или ничего. */
  private relayPendingNote(relaySid: string): string {
    const running = this.relayRunning.get(relaySid);
    if (running === undefined) return '';
    if (this.relayWaiting.get(relaySid)?.mark !== running) return INTERRUPTED_TURN_NOTE;
    // Ждёт текущий ход сессии: человеку — «не дошло» (и отметка о переносе),
    // фоновому — ничего.
    const c = this.waitingCarry(relaySid);
    return c ? relayUndeliveredNote(c) : '';
  }

  /** Ходов в полёте. 0 — можно перезапускать, не порвав ничей ответ. */
  getActiveStreamCount(): number {
    return this.activeStreams;
  }

  /**
   * Открывает ход для счётчика activeStreams. Публичные, в отличие от
   * внутреннего инкремента streamUniversalAgent: ход с вложениями
   * (ChatController.uploadAndChat) — отдельная реализация стрима, которая
   * раньше в счётчик не попадала вовсе, хотя копия файлов после потока
   * (chat-files) держит его открытым до ~60 с — ровно то время, которого
   * deploy.sh не ждёт перед рестартом, если ход не виден в активных.
   */
  beginStream(): void {
    this.activeStreams++;
  }

  /**
   * Закрывает ход. Никогда не уходит в минус: пропущенный (или задвоенный
   * по ошибке) beginStream иначе навсегда сдвинул бы счётчик, и deploy.sh
   * ждал бы несуществующий активный ход до собственного таймаута.
   */
  endStream(): void {
    if (this.activeStreams > 0) this.activeStreams--;
  }

  /**
   * Ставит метку в `map` под ключом `key`. Возвращает метку: снять её может
   * только хозяин (closeMark с той же меткой) — общий механизм для двух
   * разных карт (activeTurns, relayRunning), у каждой свой ключ и смысл.
   *
   * Метка обязана отличаться от прежней: прерванный ход (релей пре-эмптит
   * процесс сессии, когда приходит новое сообщение) доходит до finally ПОЗЖЕ,
   * чем новый ход поставил свою отметку, и безусловный delete стирал её.
   * Кабинет после этого считал, что хода нет, слал следующее «?» сразу — и
   * релей пре-эмптил уже новый ход (находка 2ff1a026).
   */
  private openMark(map: Map<string, number>, key: string, startedAt: number = Date.now()): number {
    const prev = map.get(key);
    const mark = prev !== undefined && startedAt <= prev ? prev + 1 : startedAt;
    map.set(key, mark);
    return mark;
  }

  /** Снимает метку из `map`, только если она этого хозяина: кто-то мог её уже переписать. */
  private closeMark(map: Map<string, number>, key: string, mark: number): void {
    if (map.get(key) === mark) map.delete(key);
  }

  private openTurn(key: string, startedAt: number = Date.now()): number {
    return this.openMark(this.activeTurns, key, startedAt);
  }

  /** Снимает отметку, только если она этого хода: новый ход мог её уже переписать. */
  private closeTurn(key: string, mark: number): void {
    this.closeMark(this.activeTurns, key, mark);
  }

  /**
   * Живой процесс релея данной сессии (relayRunning, ключ relaySid) — учёт
   * ОТДЕЛЬНЫЙ от activeTurns, см. комментарий у объявления relayRunning.
   * Публичные: нужны и ChatController.uploadAndChat (свой relaySid —
   * handoff.sessionId), и streamUniversalAgent.
   */
  beginRelayRun(relaySid: string): number {
    return this.openMark(this.relayRunning, relaySid);
  }

  endRelayRun(relaySid: string, mark: number): void {
    this.closeMark(this.relayRunning, relaySid, mark);
  }

  /**
   * Ход с вложениями (ChatController.uploadAndChat) — в тот же учёт, что и
   * текстовый: иначе посреди долгого разбора файла кабинет не видит хода и
   * шлёт «?» сразу, а релей его пре-эмптит.
   */
  beginUploadTurn(userId: string, assistantId: string): number {
    return this.openTurn(`${userId}_${assistantId}`);
  }

  endUploadTurn(userId: string, assistantId: string, mark: number): void {
    this.closeTurn(`${userId}_${assistantId}`, mark);
  }

  /**
   * Идёт ли прямо сейчас ход по этой паре пользователь+ассистент, и сколько он
   * уже длится. Для индикатора «ассистент работает» после перезагрузки.
   */
  getActiveTurn(userId: string, assistantId: string): { active: boolean; startedMsAgo: number } {
    const startedAt = this.activeTurns.get(`${userId}_${assistantId}`);
    return startedAt
      ? { active: true, startedMsAgo: Date.now() - startedAt }
      : { active: false, startedMsAgo: 0 };
  }

  /**
   * Ассистент самого свежего хода этого пользователя — для подписи сообщений
   * в поддержку (src/problem-report). Ход открыт в пути релея, у Маши и у
   * хода с вложениями (ChatController.uploadAndChat, beginUploadTurn) — все
   * три пишут в тот же activeTurns. Ключ — `${userId}_${assistantId}`, а в
   * userId подчёркиваний не бывает (телефон или UUID). Хода нет — null.
   */
  activeAssistantFor(userId: string): string | null {
    const prefix = `${userId}_`;
    let best: { id: string; at: number } | null = null;
    for (const [key, at] of this.activeTurns) {
      if (!key.startsWith(prefix)) continue;
      if (!best || at > best.at) best = { id: key.slice(prefix.length), at };
    }
    return best ? best.id : null;
  }

  // Точка «Чистого листа» — часть ключа: человек нажал «Чистый лист» и в
  // пределах окна дедупа повторил тот же вопрос, чтобы спросить заново без
  // старого контекста. Без точки в ключе он получил бы «уже ответил выше», а
  // тот ответ — над чертой, из прошлого разговора.
  private dupKey(userId: string, assistantId: string, message: string, resetAt?: Date | null): string {
    return `${userId}::${assistantId}::${resetAt?.getTime() ?? ''}::${(message || '').trim().slice(0, 300)}`;
  }

  constructor(
    private readonly pg: PgService,
    @Optional() private readonly neo4j: Neo4jService,
    private readonly tools: ChatToolsService,
    private readonly claudeCli: ClaudeCliService,
    private readonly language: LanguageService,
    private readonly balanceCtx: BalanceContextService,
    @Optional() private readonly tasksService?: TasksService,
    @Optional() private readonly events?: EventsService,
    @Optional() private readonly talerIdOauth?: TalerIdOauthService,
    @Optional() private readonly businessProfile?: BusinessProfileService,
    @Optional() private readonly rooms?: RoomService,
    // Опционален по той же причине, что и rooms: ChatService поднимается и в
    // окружениях без встреч, а падать на старте из-за ненужного клиента незачем.
    @Optional() private readonly talerIdRooms?: TalerIdRoomClient,
    // Тоже опционален: в окружении без модуля интеграций (тесты, урезанные
    // сборки) отсутствие выключателей не должно ронять чат. Трактуется как
    // «ограничений нет» — иначе тесты чата молча потеряли бы карточку.
    @Optional() private readonly integrations?: IntegrationFlagsService,
    // Копия файлов ассистента в MinIO (chat-files). Последним и @Optional:
    // спеки собирают ChatService позиционно. Без него ссылки остаются на
    // релее, как до фичи, и в лог уходит предупреждение. Что он реально
    // подключён, сторожит chat.module.chat-files.spec.ts.
    @Optional() private readonly chatFiles?: ChatFileStore,
    // Сторож «стоимость растёт с каждым ответом». Последним и @Optional по
    // той же причине, что chatFiles; что он подключён, сторожит
    // chat.module.chat-files.spec.ts.
    @Optional() private readonly costGrowth?: CostGrowthService,
    // Карточки действий продуктов (создание бота, удаление). Последним и
    // @Optional по той же причине, что chatFiles; что модуль подключён,
    // сторожит chat.product-actions-wiring.spec.ts.
    @Optional() private readonly productActions?: ProductActionsService,
    // Модель ответов человека: личный выбор или общий рубильник (админка,
    // spec 2026-10-30-llm-provider-switch, 2026-10-31-global-llm-switch).
    // Последним и @Optional по той же причине, что chatFiles.
    @Optional() private readonly llmProvider?: UserLlmProviderService,
    // Приписка пробы без входа (src/guest-trial/guest-carry.ts). Последним и
    // @Optional по той же причине, что chatFiles: спеки собирают ChatService
    // позиционно. Тип — именно класс RedisService, а не интерфейс CarryStore:
    // интерфейс стирается в Object при компиляции в JS, Nest не найдёт
    // провайдер по типу Object, и @Optional молча подставит undefined.
    // Сторож — chat.service.guest-carry.spec.ts (design:paramtypes).
    @Optional() private readonly redis?: RedisService,
    // Память загрузок (spec 2026-11-13-chat-upload-memory): реестр исходников
    // пользователя в Postgres/MinIO. Последним и @Optional по той же причине,
    // что chatFiles: спеки собирают ChatService позиционно, а без реестра ходы
    // идут как до фичи. Тип — класс ChatUploadsService (сторож design:paramtypes
    // — chat-uploads/chat-uploads.prompt.spec.ts).
    @Optional() private readonly chatUploads?: ChatUploadsService,
    // Точка «Чистого листа» (spec 2026-11-17-context-reset). Последним и
    // @Optional: спеки собирают сервис позиционно; без него точки нет.
    // Тип — класс (сторож design:paramtypes — chat.service.context-reset.spec.ts).
    @Optional() private readonly contextResets?: ChatContextResetService,
  ) {}

  /**
   * Ссылки `[Скачать имя](адрес релея)` → на наше хранилище (chat-files/relay-links.ts).
   * Публичный: им же пользуется ход с вложениями в ChatController.
   *
   * opts.budgetMs — остаток бюджета хода на копирование (см.
   * streamUniversalAgent: несколько вызовов за один ход делят один дедлайн).
   * Без него — полный PERSIST_TURN_BUDGET_MS, как раньше.
   */
  storeRelayLinks(lines: string[], agentUrl: string, opts?: { budgetMs?: number; userId?: string }): Promise<string[]> {
    return storeRelayLinks(lines, agentUrl, this.chatFiles, (m) => this.logger.warn(m), opts);
  }

  /**
   * Agent-direct: the TalerID fields to hand the file-agent for a connected user,
   * or null when the user hasn't connected the ecosystem (a single cheap DB read
   * for the vast majority). token = the full-scope access token (rotation-safe,
   * cached); mcpUrl = the MCP endpoint of the env this backend points at, so the
   * shared file-agent hits staging vs api.talerid.io correctly. Never throws —
   * a mint failure degrades to null (agent runs without TalerID tools).
   */
  async taleridAgentFields(userId: string): Promise<{ token: string; mcpUrl: string } | null> {
    if (!this.talerIdOauth) return null;
    let token: string | null = null;
    try {
      token = await this.talerIdOauth.getBackendAccessToken(userId);
    } catch (e: any) {
      this.logger.warn(`talerid token mint failed for ${userId}: ${e?.message}`);
      return null;
    }
    if (!token) return null;
    const base = (process.env.TALERID_BASE_URL || 'https://staging.id.taler.tirol').replace(/\/$/, '');
    return { token, mcpUrl: `${base}/mcp` };
  }

  // Эвристика англ-утечки: длинный ответ, в котором почти нет кириллицы (после
  // вырезания кода/URL) — вероятно, ассистент «съехал» на английский или утёк
  // служебный вывод. Для агрегатной телеметрии (не для блокировки).
  /**
   * Письменность текста: кириллица / латиница / китайский. 'unknown' — букв
   * слишком мало либо ни одна не набирает уверенного большинства.
   */
  private dominantScript(text: string): 'cyrillic' | 'latin' | 'han' | 'unknown' {
    if (!text) return 'unknown';
    const cleaned = text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/`[^`]*`/g, ' ');
    const cyr = (cleaned.match(/\p{Script=Cyrillic}/gu) || []).length;
    const lat = (cleaned.match(/\p{Script=Latin}/gu) || []).length;
    const han = (cleaned.match(/\p{Script=Han}/gu) || []).length;
    const total = cyr + lat + han;
    if (total < 40) return 'unknown';
    const [best, score] = ([['cyrillic', cyr], ['latin', lat], ['han', han]] as const)
      .reduce((a, b) => (b[1] > a[1] ? b : a));
    // Смешанный текст (термины латиницей в русском ответе) не считаем сменой
    // языка: у ответа на русском с парой английских слов латиница не наберёт 60%.
    return score / total >= 0.6 ? best : 'unknown';
  }

  /** Ожидаемая письменность для языка интерфейса. */
  private scriptForLanguage(lang: string): 'cyrillic' | 'latin' | 'han' | 'unknown' {
    if (lang === 'ru') return 'cyrillic';
    if (lang === 'zh') return 'han';
    if (['en', 'es', 'de', 'fr', 'pt'].includes(lang)) return 'latin';
    return 'unknown';
  }

  /**
   * Ответ не на том языке, на котором к ассистенту обратились.
   *
   * Прежняя версия называлась looksEnglishLeak и считала дефектом любой текст,
   * где меньше 10% кириллицы. Это верно ровно для одноязычного продукта: у нас
   * семь локалей, и корректный ответ англичанину, немцу, испанцу, французу или
   * португальцу попадал под правило наравне с настоящей утечкой. Китайский —
   * всегда, в нём кириллицы не бывает в принципе. 15.08.2026 такой алерт уже
   * прилетел на ровном месте.
   *
   * Опорой служит язык последней реплики пользователя, а не профиль: языковая
   * директива прямо разрешает ассистенту перейти на язык собеседника
   * (LanguageService.buildDirective), да и в профиле язык задан у меньшинства —
   * на 15.08.2026 у 21 учётки из 182. Профиль используется, когда по реплике
   * судить не о чем: короткое «ок», смайлик, ссылка.
   */
  private looksLanguageMismatch(response: string, userLanguage: string, userMessage: string): boolean {
    const responseScript = this.dominantScript(response);
    if (responseScript === 'unknown') return false; // коротко или смешанно — не судим

    // Нужны ДВА независимых подтверждения: и язык профиля, и письменность
    // реплики должны указывать в одну сторону. Расходятся — молчим.
    //
    // Раньше реплика перебивала профиль, и это давало ложные срабатывания на
    // ровном месте. 02.09.2026: пользователь 70005550001 отлаживал вёрстку и
    // вставлял в чат вывод консоли и CSS — «--- ДИАГНОСТИКА БЛОГА --- VM464:4
    // HTML тег: <html data-theme="dark" ...». После очистки в его реплике 59
    // символов кириллицы против 137 латиницы, то есть 70 % — детектор решил,
    // что человек пишет на латинице. Ассистент ответил по-русски (616 против
    // 10, 98 % кириллицы), и корректный ответ засчитался нарушением. Шесть
    // таких ходов за вечер дали алерт «21 % ответов не на языке собеседника»
    // при выборке в 24 ответа.
    //
    // Очистка в dominantScript снимает тройные кавычки, URL и одиночные
    // бэктики, но вставленный лог или CSS без разметки под неё не попадает, а
    // угадывать «где тут код» — гонка, которую не выиграть.
    //
    // Цена решения: перестаём ловить случай «человек сменил язык, ассистент не
    // последовал» — там профиль и реплика расходятся по определению. Метрика
    // агрегатная и ничего не блокирует, поэтому точность здесь важнее полноты:
    // ложный алерт стоит разбирательства, пропущенный — строчки в статистике.
    const fromMessage = this.dominantScript(userMessage);
    const fromProfile = this.scriptForLanguage(userLanguage);
    if (fromProfile === 'unknown') return false;

    // Реплика не информативна («ок», смайлик, ссылка) — судим по профилю, как
    // и раньше: короткий текст кодом не загрязнён, подвоха там нет.
    if (fromMessage === 'unknown') return responseScript !== fromProfile;

    // Реплика информативна, но расходится с профилем — молчим. Это либо
    // человек действительно перешёл на другой язык (директива это разрешает,
    // дефекта нет), либо он вставил лог и код и только выглядит иноязычным.
    // Различить их надёжно нельзя, а цена ошибки несимметрична: ложный алерт
    // стоит разбирательства, пропущенный — строчки в статистике.
    if (fromMessage !== fromProfile) return false;

    return responseScript !== fromMessage;
  }

  /**
   * Служебный отказ Claude CLI, притворившийся ответом ассистента: протухший
   * вход, исчерпанная сессия, пустой баланс. Такой «ответ» нельзя ни показывать
   * дословно, ни тарифицировать.
   *
   * Ограничение по длине — намеренное. Отказ CLI это одна короткая строка
   * целиком; настоящий ответ ассистента, который лишь ЦИТИРУЕТ такую фразу
   * («у меня выскочило „Not logged in“, что делать?»), под порог не попадёт и
   * пострадать не должен.
   */
  private looksCliFailure(text: string): boolean {
    const t = (text || '').trim();
    if (!t || t.length > 300) return false;
    return /Not logged in|Please run \/login|hit your (session|usage) limit|Invalid API key|Credit balance is too low|OAuth token (has )?expired/i.test(t);
  }

  /**
   * Ассистент по идентификатору из запроса. Вынесено из streamChat, чтобы ход с
   * вложениями искал того же ассистента тем же способом: разойдись эти две
   * выборки — и файл ушёл бы к другой персоне.
   *
   * Custom-agent ветка ("custom:<uuid>") проверяет владельца: чужим кастомным
   * ассистентом воспользоваться нельзя.
   */
  private async resolveAgent(userId: string, assistantId: string): Promise<any | null> {
    if (assistantId.startsWith('custom:')) {
      const customId = assistantId.substring('custom:'.length);
      const customRes = await this.pg.query(
        `SELECT id, name, description, system_prompt FROM custom_agents
          WHERE id = $1 AND owner_user_id = $2
          LIMIT 1`,
        [customId, userId],
      );
      if (customRes.rows[0]) {
        // Shape matches the agents table row used downstream
        return {
          id: `custom:${customRes.rows[0].id}`,
          name: customRes.rows[0].name,
          display_name: customRes.rows[0].name,
          description: customRes.rows[0].description || '',
          system_prompt: customRes.rows[0].system_prompt || '',
        };
      }
      // Orphaned / not owned — fall back to the platform default agent (Роман, id=1)
      this.logger.warn(`custom agent ${customId} not found or not owned by ${userId}, falling back to default`);
      // is_active обязателен: скрытый ассистент не должен становиться
      // платформенным дефолтом. Точечные выборки по id/name ниже фильтр
      // НЕ применяют сознательно — иначе у тех, кто уже разговаривает со
      // скрытым ассистентом, чат перестал бы открываться.
      const fallbackRes = await this.pg.query('SELECT * FROM agents WHERE is_active ORDER BY id LIMIT 1');
      return fallbackRes.rows[0] || null;
    }
    const isNumeric = /^\d+$/.test(assistantId);
    const agentRes = isNumeric
      ? await this.pg.query('SELECT * FROM agents WHERE id = $1 LIMIT 1', [parseInt(assistantId, 10)])
      : await this.pg.query('SELECT * FROM agents WHERE name = $1 LIMIT 1', [assistantId]);
    return agentRes.rows[0] || null;
  }

  private async profileTextForPrompt(userId: string, text: string | undefined): Promise<string> {
    if (!text || !text.trim()) return '';
    return (await automaticProfilingAllowed(this.pg, userId)) ? text : '';
  }

  /**
   * Стабильная часть промпта для релея: identity, персона из БД, коллеги,
   * профиль, карточка бизнеса. Уезжает в `--system-prompt`, поэтому шлётся раз
   * на сессию и кэшируется, а не переклеивается в каждую реплику.
   *
   * Общая для текстового хода и хода с вложениями: у них ОДНА сессия на релее,
   * и разные системные промпты в ней означали бы, что ассистент меняет личность
   * от того, приложил пользователь файл или нет.
   */
  private async buildRelayStablePrefix(opts: {
    agentId: string;
    agentName: string;
    agentDescription?: string;
    agentSystemPrompt?: string;
    agentCategory?: string | null;
    userId: string;
    userLanguage: string;
    profileText?: string;
    /** Клиент рисует карточки вопросов (см. client-ui.ts, ask-rule.ts). */
    ask?: boolean;
    /** Сборка из стора: карта без партнёрской программы и без адресов кабинета (см. platform-guide.ts). */
    storeBuild?: boolean;
    /** Точные вставленные блоки для повторной проверки consent перед dispatch. */
    profilingBlocks?: RelayProfilingBlocks;
  }): Promise<string> {
    const { agentId, agentName, userId, userLanguage } = opts;
    const agentDescription = opts.agentDescription || '';
    const agentSystemPrompt = opts.agentSystemPrompt || '';

    // Identity prefix — remote agent (r.linkeon.io) defaults to Claude persona; force the persona we want.
    let stablePrefix =
      `СИСТЕМНАЯ ИНСТРУКЦИЯ (имеет приоритет над всеми остальными). ` +
      `Ты ассистент по имени **${agentName}**${agentDescription ? ` — ${agentDescription}` : ''} на платформе LINKEON.IO. ` +
      `Всегда представляйся именно как ${agentName}. Себя называй только этим именем: не говори, что ты Claude или другая модель. ` +
      `На вопрос, на каких нейросетях работает Linkeon, отвечай по справке Linkeon (тема how-it-works) — это рассказ о платформе, а не смена твоего имени. ` +
      `Если пользователь обращается к тебе по имени — отвечай как ${agentName}, не уточняй, не "поправляй" пользователя и не извиняйся за имя. ` +
      `Не добавляй P.S. о собственной идентичности. ` +
      LanguageService.buildDirective(userLanguage) + `\n`;

    // Пользовательский ассистент (custom:<uuid>, см. resolveAgent): промпт ему
    // написал сам пользователь.
    const isCustom = agentId.startsWith('custom:');

    // Inject persona-specific system prompt from DB so каждый ассистент (Оля, Михаил, ...)
    // сохраняет свой характер, методики и стиль при работе через r.linkeon.io.
    if (agentSystemPrompt && agentSystemPrompt.trim()) {
      stablePrefix += `--- Персона и инструкции ассистента ${agentName} ---\n${agentSystemPrompt.trim()}\n\n`;
    }
    // Кризисное правило — сразу за персоной, там же, где оно стоит у штатных
    // ассистентов в конце их промпта из БД. Только пользовательским: у штатных
    // оно уже есть, второй экземпляр не нужен (см. crisis-rule.ts).
    // И одна строка про справку: карты и инициативы своему ассистенту не даём
    // — его персону написал пользователь.
    if (isCustom) stablePrefix += `${CRISIS_RULE}\n\n${customAssistantHelpLine(LINKEON_HELP_CLI_TOOL_NAME)}\n\n`;

    // Coworker awareness — каждый ассистент должен знать про остальных, чтобы
    // суметь представить их пользователю и не делать вид, что новых коллег нет.
    // В список — только те, кого пользователь может выбрать: активные и не
    // служебные (см. coworkers.ts). Иначе ассистент предлагает переключиться
    // на того, кого на экране выбора нет.
    //
    // Пользовательскому ассистенту блок не добавляется. Так было и раньше, но
    // нечаянно: Number('custom:…') даёт NaN, запрос падал на сравнении с
    // integer, и ошибку молча глушил catch.
    if (!isCustom) {
      try {
        const coworkers = await loadCoworkers(this.pg, Number(agentId), userLanguage);
        if (coworkers.length > 0) {
          const lines = coworkers
            .map((a) => `• ${a.display_name} — ${a.description}`)
            .join('\n');
          // Что делать с просьбой из чужой области — по категории ассистента:
          // узким специалистам мягкая переадресация, Роману прежняя строка
          // (colleagues-rule.ts, решение владельца 27.10.2026).
          stablePrefix +=
            `--- Коллеги-ассистенты в Linkeon ---\n` +
            `${lines}\n\n` +
            `${colleaguesRule(opts.agentCategory)}\n\n`;
        }
      } catch { /* non-fatal — продолжаем без блока коллег */ }

      // Платформа и пометка про раздел «ИНСТРУМЕНТЫ» — тем же штатным, что и
      // коллеги (см. platform-guide.ts). Текст зависит от языка и признака
      // стора; переключение одного пользователя между стором и вебом стоит
      // одного хода по холодному кэшу, как у правила карточек.
      stablePrefix += `${platformGuide(userLanguage, { helpTool: LINKEON_HELP_CLI_TOOL_NAME, store: opts.storeBuild, initiative: true })}\n\n${TOOLS_LIST_NOTE}\n\n`;
    }

    // Правила длинной работы с файлами — всем ассистентам релея, и штатным, и
    // пользовательским (work-rules.ts; находки «Затыков недели» 02.11.2026).
    // До профиля: профиль меняется от консолидации, правила — нет, и начало
    // префикса остаётся кэшируемым.
    stablePrefix += `${WORK_RULES}\n\n`;

    // Правила сдачи результата (result-rules.ts; «Затыки недели» 16.11.2026) —
    // сразу за правилами работы с файлами и тоже до профиля. У магазинной
    // сборки правило 4 — без цены и баланса (Apple 3.1.1).
    stablePrefix += `${resultRules({ store: opts.storeBuild === true })}\n\n`;

    // Правила разговора (dialog-rules.ts; «Затыки недели» 14.12.2026) — сразу
    // за правилами результата, тоже до профиля. Одни на веб и магазинную сборку.
    stablePrefix += `${DIALOG_RULES}\n\n`;

    // Профиль и бизнес-карточка — в СТАБИЛЬНУЮ часть, к персоне.
    //
    // Они меняются, но не от хода к ходу: профиль пополняется консолидацией
    // после разговоров, бизнес-карточка — при правках пользователя. В теле
    // реплики они стоили до 6 КБ на КАЖДЫЙ ход у людей с наполненным графом
    // (интересы, желания, убеждения) и оседали в истории отдельной копией.
    //
    // Класть их в --system-prompt безопасно: проверено 30.08.2026, что при
    // --resume новый системный промпт ПРИМЕНЯЕТСЯ (сессия резюмилась с другим
    // именем ассистента и модель отвечала новым). То есть обновлённый профиль
    // доедет со следующим же ходом, а не застрянет до конца сессии.
    // С CLI 2.1.280 (на релее с 23.09) это держится только на флаге
    // --system-prompt-snapshot off в relay-agent/server.mjs: без него CLI
    // замораживает промпт снимком и на resume шлёт старый. 24.10.2026 Кира
    // по снимку от 19.10 предлагала уже снятый Kling.
    //
    // Цена: изменение профиля меняет системный промпт, то есть начало префикса,
    // и один ход пройдёт по холодному кэшу. Это правильный размен — платим
    // ровно тогда, когда профиль реально изменился, а не 44 раза подряд.
    const allowedProfileText = await this.profileTextForPrompt(userId, opts.profileText);
    if (allowedProfileText) {
      const profileBlockStart = stablePrefix.length;
      stablePrefix += `User profile:\n${allowedProfileText}\n\n`;
      if (opts.profilingBlocks) {
        opts.profilingBlocks.personal = relayProfilingInsertion(stablePrefix, profileBlockStart);
      }
    }
    // Бизнес-карточка: общее знание о деле пользователя для всех ассистентов.
    // Полная у category='business', одна строка у остальных — решает сервис.
    if (this.businessProfile) {
      try {
        const biz = (await automaticProfilingAllowed(this.pg, userId))
          ? await this.businessProfile.renderForPrompt(userId, opts.agentCategory)
          : '';
        if (biz) {
          const businessBlockStart = stablePrefix.length;
          stablePrefix += biz + '\n\n';
          if (opts.profilingBlocks) {
            opts.profilingBlocks.business = relayProfilingInsertion(stablePrefix, businessBlockStart);
          }
        }
      } catch (e: any) {
        this.logger.warn(`business profile injection failed: ${e?.message}`);
      }
    }

    // Правило карточек — сюда, в системный промпт, а не в реплику: релей
    // резюмит сессию, и реплики в ней копятся (см. ask-rule.ts).
    //
    // Ключ сессии на релее общий у веба и мобилки (relay-session.ts), а
    // правило добавляет только веб. Значит, при переключении клиента одного
    // пользователя между вебом и мобилкой системный промпт меняется — один
    // ход после переключения идёт по холодному кэшу релея. Осознанный
    // размен: платим кэшем ровно за переключение, а не постоянно.
    if (opts.ask) stablePrefix += `${ASK_RULE}\n\n`;

    // Consent мог измениться между чтением личного и бизнес-профиля. На границе
    // готового промпта удаляем ровно те блоки, которые вставили выше.
    if (!(await automaticProfilingAllowed(this.pg, userId))) {
      stablePrefix = stripRelayProfilingBlocks(stablePrefix, opts.profilingBlocks || {});
    }

    // Сторож размера: stablePrefix уходит релею ОДНИМ аргументом CLI (предел
    // 128 КБ на аргумент) — WORK_RULES и resultRules держат свои бюджеты (≤ 6 КБ
    // каждый, work-rules.spec.ts и result-rules.spec.ts), но персона ассистента,
    // коллеги, профиль и бизнес-карточка вместе могут раздуть префикс
    // незаметно, по кускам.
    // 100 000 — заранее, с запасом до предела. В лог — только метрика (длина,
    // agentId, признак custom), без текста самого промпта: в нём профиль и
    // бизнес-карточка пользователя.
    const prefixBytes = Buffer.byteLength(stablePrefix, 'utf8');
    if (prefixBytes > 100_000) {
      this.logger.warn(
        `buildRelayStablePrefix: ${prefixBytes} байт для agentId=${agentId}` +
        `${isCustom ? ' (custom)' : ''} — близко к пределу аргумента CLI (128 КБ)`,
      );
    }

    return stablePrefix;
  }

  /**
   * Хвост переписки для релея. Вставляется ТОЛЬКО когда сессия стартует без
   * --resume: в resumed-сессии история уже есть, и копия в теле реплики была бы
   * её вторым дословным экземпляром (309k символов из 813k в замеренной сессии).
   */
  private renderHistoryBlock(recentHistory: { type: string; content: string }[]): string {
    if (recentHistory.length === 0) return '';
    // stripLeakedToolSyntax: заражённая история заставляет модель имитировать
    // текстовый tool-синтаксис вместо реальных вызовов (см. инцидент 2026-07-10).
    const historyLines = recentHistory
      .slice(-6)
      .map(m => `${m.type === 'user' ? 'User' : 'Assistant'}: ${this.stripLeakedToolSyntax(m.content)}`)
      .join('\n');
    return `Recent conversation context:\n${historyLines}\n\n`;
  }

  /**
   * Блок памяти загрузок сессии (spec 2026-11-13-chat-upload-memory, Task 6;
   * строка файла — spec 2026-11-16, раздел 2): до 10 последних исходников из
   * реестра chat_uploads, по строке на файл — id (его ассистент передаёт в
   * note_file), имя, вид, дата загрузки, комментарий ассистента и, следующей
   * строкой, короткоживущая подписанная ссылка на чтение (формат —
   * ChatUploadsService.assistantBlock). Ротация вырезает блок `User uploaded
   * files` из переносимого хвоста релея, поэтому память восстанавливается из
   * реестра на КАЖДОМ ходе.
   *
   * Релей: результат — только в пер-ходовую часть промпта (тело реплики),
   * никогда в buildRelayStablePrefix: подписи чеканятся заново каждый ход и в
   * системном промпте сломали бы кэш релея.
   *
   * Маша (локальный CLI, streamChat): блок идёт в opts.system — после
   * волатильной части и перед хвостом языка, который обязан остаться
   * последней строкой. Отдельного кэшируемого системного промпта у неё нет:
   * ClaudeCliService склеивает system с репликой в одно тело `-p`.
   *
   * rawSessionId — сырой ключ сессии Postgres (custom_chat_history,
   * chat_uploads): freshSessionId пинга или `${userId}_${assistantId}`, БЕЗ
   * языкового суффикса ключа релея.
   *
   * Флаг CHAT_UPLOADS_ENABLED выключен или реестра нет — пустая строка; сбой
   * БД или подписи логируется и тоже даёт пустую строку: ход не должен падать
   * из-за памятки о файлах. В журнал — только вид ошибки (err-kind.ts):
   * текст ошибки pg может повторять данные запроса, а ключ сессии содержит
   * userId — у телефонных аккаунтов это номер телефона. Подписанные ссылки
   * в лог не пишутся.
   */
  private async uploadContextBlock(
    userId: string,
    rawSessionId: string,
    // Файлы этого хода (уже в промпте путями на релее); нечего исключать —
    // undefined явно: параметр обязателен позиционно, раз за ним идёт точка.
    excludeIds: string[] | undefined,
    // Точка «Чистого листа»: файлы до неё ассистенту не напоминаем. Нет точки
    // (или пинг) — null явно. Обязательный: с необязательным вызов без точки
    // молча компилировался — так ветка Маши из main возвращала файлы до
    // точки. Теперь такой вызов ловит tsc.
    since: Date | null,
  ): Promise<string> {
    if (!this.chatUploads || process.env.CHAT_UPLOADS_ENABLED !== 'true') return '';
    try {
      const records = await this.chatUploads.recentForSession(userId, rawSessionId, excludeIds || []);
      return this.chatUploads.assistantBlock(afterReset(records, since, (r) => r.createdAt));
    } catch (e: any) {
      this.logger.warn(`upload context failed: ${errKind(e)}`);
      return '';
    }
  }

  /**
   * Точка «Чистого листа» пары. Сбой чтения не роняет ход: ассистент ответит
   * с прежней памятью — хуже, чем с чистой, но лучше, чем никак.
   */
  private contextResetAt(userId: string, assistantId: string): Promise<Date | null> {
    return ChatContextResetService.getOrNull(this.contextResets, userId, String(assistantId), (m) => this.logger.warn(m));
  }

  /**
   * Всё, что ход с вложениями обязан сказать релею, чтобы попасть в ТОТ ЖЕ
   * разговор, что и текстовый ход: ключ сессии, персона, хвост переписки.
   *
   * Отдельный метод, а не копия логики в контроллере: ровно из-за такой копии
   * загрузка файлов три недели жила своей сессией (см. relay-session.ts).
   */
  async buildUploadHandoff(p: {
    userId: string;
    assistantId: string;
    profileText?: string;
    /**
     * ID исходников, сохранённых ЭТИМ ходом (контроллер сохраняет их до
     * сборки handoff). В блок памяти не включаются: файлы текущего хода уже
     * есть в multipart-промпте путями на релее, второй экземпляр только
     * путал бы модель.
     */
    savedUploadIds?: string[];
    // Подсказка языка из запроса — ровно та же, что у текстового хода. Без неё
    // у пользователя с пустым языком в профиле ключи снова разъедутся: текст
    // ушёл бы в `_en`, а файл — в `_ru` по умолчанию.
    requestLang?: string;
    // Клиент рисует карточки вопросов. Сессия у загрузки и текста одна, и
    // системный промпт обязан совпадать — иначе правило то есть, то нет.
    ask?: boolean;
    /** Сборка из стора и что умеет клиент — для справки (client-kind.ts). */
    storeBuild?: boolean;
    ui?: ClientUi;
  }): Promise<UploadHandoff> {
    // Изолированной fresh-сессии у загрузок нет (spec 2026-11-17-context-reset):
    // она осталась только у пингов мониторинга, а пинги файлов не шлют.
    // «Чистый лист» здесь — точка, та же, что у текстового хода.
    const { userId, assistantId } = p;
    const profileText = p.profileText || '';
    const userLanguage = await this.language.resolveUserLanguage(userId, p.requestLang);
    const resetAt = await this.contextResetAt(userId, assistantId);
    const baseSessionId = relaySessionKey(userId, assistantId, userLanguage, undefined, resetAt);
    const profilingBlocks: RelayProfilingBlocks = {};

    // Персона — best-effort: не нашли ассистента, отвалилась БД — ход с файлом
    // всё равно должен состояться. Ключ сессии при этом уже правильный, то есть
    // главное (файл виден дальше в разговоре) не зависит от этой ветки.
    let systemPrompt = '';
    let isCustom = assistantId.startsWith('custom:');
    try {
      const agent = await this.resolveAgent(userId, assistantId);
      if (agent) {
        isCustom = String(agent.id).startsWith('custom:');
        systemPrompt = await this.buildRelayStablePrefix({
          agentId: String(agent.id),
          agentName: agent.name,
          agentDescription: agent.description || '',
          agentSystemPrompt: agent.system_prompt || '',
          agentCategory: agent.category,
          userId,
          userLanguage,
          profileText,
          ask: p.ask,
          storeBuild: p.storeBuild,
          profilingBlocks,
        });
      }
    } catch (e: any) {
      this.logger.warn(`upload handoff: persona build failed for ${userId}_${assistantId}: ${e?.message}`);
    }

    let history = '';
    try {
      const histRes = await this.pg.query(
        `SELECT sender_type, content, created_at FROM custom_chat_history
         WHERE session_id = $1
         ORDER BY created_at DESC LIMIT 10`,
        [`${userId}_${assistantId}`],
      );
      // Хвост — только после точки, тем же фильтром, что у текстового хода.
      history = this.renderHistoryBlock(
        afterReset(histRes.rows, resetAt, (r: any) => r.created_at).reverse().map((r: any) => ({
          type: r.sender_type === 'human' ? 'user' : 'assistant',
          content: r.content,
        })),
      );
    } catch (e: any) {
      this.logger.warn(`upload handoff: history build failed for ${userId}_${assistantId}: ${e?.message}`);
    }

    // Память загрузок сессии — тот же сырой ключ Postgres, что у истории выше.
    // Файлы текущего хода (savedUploadIds) исключены: они уже в multipart-промпте.
    const uploadContext = await this.uploadContextBlock(
      userId,
      `${userId}_${assistantId}`,
      p.savedUploadIds,
      resetAt,
    );

    // Даже пустой новый systemPrompt не стирает профиль из resumed-сессии.
    // Поэтому ключ выбирается по текущему consent, как и в текстовом ходе.
    const sessionId = relaySessionForProfiling(
      baseSessionId,
      await automaticProfilingAllowed(this.pg, userId),
    );

    // Инструменты точки продуктов — те же, что у текстового хода: сессия на
    // релее одна, и её системный промпт обещает справку.
    const products = productsRelayFields(userId, {
      lang: userLanguage,
      client: clientKind(!!p.storeBuild, p.ui ?? NO_CLIENT_UI),
      agent: isCustom ? 'custom' : 'staff',
    });
    // Инструменты Linkeon и папка хода — те же, что у текстового хода этой сессии.
    const linkeon = linkeonRelayFields(userId, sessionId);

    return { baseSessionId, sessionId, systemPrompt, history, uploadContext, products, linkeon, profilingBlocks, userLanguage };
  }

  /** Последняя проверка непосредственно перед multipart `fd.append` контроллера. */
  async finalizeUploadHandoffForDispatch(userId: string, handoff: UploadHandoff): Promise<UploadHandoff> {
    const allowed = await automaticProfilingAllowed(this.pg, userId);
    const sessionId = relaySessionForProfiling(handoff.baseSessionId, allowed);
    return {
      ...handoff,
      sessionId,
      systemPrompt: allowed
        ? handoff.systemPrompt
        : stripRelayProfilingBlocks(handoff.systemPrompt, handoff.profilingBlocks),
      linkeon: linkeonRelayFields(userId, sessionId),
    };
  }

  async streamChat(
    userId: string,
    message: string,
    assistantId: string,
    sessionId: string,
    profileText: string,
    res: Response,
    req?: Request,
    // Изолированная fresh-сессия: история и запись идут в отдельную сессию
    // (sessionId), прошлые задачи в промпт не инжектятся. Профиль ЧИТАЕТСЯ
    // (вариант A) и ФОРМИРУЕТСЯ (consolidateFromChat работает от переданных
    // сообщений). «Чистый лист» живого человека — уже не это, а точка отсчёта
    // (contextResets, spec 2026-11-17-context-reset); изолированный путь
    // остаётся для пингов мониторинга.
    fresh: boolean = false,
    // Язык интерфейса из тела запроса — подсказка на случай пустого профиля.
    // Профиль остаётся главным, приоритет разбирает resolveUserLanguage.
    requestLang?: string,
    // Часовой пояс клиента (IANA, из Intl.DateTimeFormat). Без него модель
    // живёт по UTC сервера и расходится с пользователем: юрист из ЯНАО (UTC+5)
    // 11.08 писала «я тебе в 19:44 файлы направляю», а ассистент видел 14:44 и
    // объяснял ей эту разницу вручную посреди рабочего разговора.
    clientTz?: string,
    // Запрос из сборки для App Store или Google Play: ссылок на пополнение в
    // промпте быть не должно. См. BalanceContextService.buildContextForPrompt.
    storeBuild: boolean = false,
    // Пинг мониторинга, а не живой пользователь: ход уходит на дешёвую модель.
    // Разрешён только тестовым аккаунтам — проверка в chat.controller.ts.
    probe: boolean = false,
    // Что умеет клиент: шаги работы и карточки вопросов (см. client-ui.ts).
    // Не прислал — не умеет: мобилка и старый веб получают ход как раньше.
    ui: ClientUi = NO_CLIENT_UI,
  ): Promise<void> {
    // Момент хода — для задач, извлечённых из него в фоне: created_at задачи =
    // момент разговора, а не фоновой вставки. Иначе точка «Чистого листа»,
    // нажатая сразу после ответа, оказалась бы раньше задачи из старого
    // разговора и пропустила бы её за черту. Берём до любых await. Часы Node
    // против часов базы (точка ставится по now() базы) — перекос в секунды
    // безопасен, см. спеку 2026-11-17-context-reset, «Риски».
    const turnAt = new Date();
    // Get agent
    const agent = await this.resolveAgent(userId, assistantId);
    if (!agent) {
      res.status(404).json({ error: 'Agent not found' });
      return;
    }
    // Get chat history (individual rows: session_id, sender_type, content)
    // fresh: история и запись — в отдельной fresh-сессии из controller'а.
    const chatSessionId = fresh ? sessionId : `${userId}_${assistantId}`;
    // Точка «Чистого листа»: ассистент помнит только то, что после неё. У пинга
    // мониторинга (fresh) своя изолированная сессия — точка ему не нужна.
    const resetAt = fresh ? null : await this.contextResetAt(userId, String(assistantId));

    // Ссылка на комнату Linkeon замыкает ход: показываем карточку «Зайти во
    // встречу» и в модель не идём. Иначе за каждую вставленную ссылку платим
    // ход LLM и получаем два ответа — карточку и рассуждение ассистента о ней.
    // Тот же приём, что у приветствия и у сообщения о нехватке токенов ниже.
    const meetingLink = this.rooms ? parseMeetingLink(message) : null;
    if (meetingLink) {
      // Выключенная интеграция не показывает карточку вовсе: ссылка остаётся
      // обычной ссылкой в разговоре. Кнопка, которая заведомо откажет, хуже
      // её отсутствия — тот же довод, что и у комнаты под паролем ниже.
      //
      // Свои комнаты (`linkeon`) не интеграция и флага не имеют.
      const allowed =
        meetingLink.provider === 'linkeon' ||
        !this.integrations ||
        (await this.integrations.enabled(`meeting:${meetingLink.provider}`));
      // Своя комната и чужая проверяются в разных местах, но ведут себя
      // одинаково: нашли живую — показываем карточку, не нашли — это была
      // обычная ссылка в разговоре, идём обычным путём и не мешаем.
      const room = !allowed
        ? null
        : meetingLink.provider === 'meet' ||
          meetingLink.provider === 'zoom' ||
          meetingLink.provider === 'teams' ||
          meetingLink.provider === 'telemost'
        // Проверять существование встречи нечем: публичной ручки у Meet нет.
        // Карточку показываем сразу — цена ошибки невелика, а требовать
        // проверки значит не показывать карточку никогда.
        //
        // Но если моста для этой площадки нет, входить некуда вовсе, и
        // карточка только обманывала бы: кнопка отказывала бы всегда. Тогда
        // ссылка остаётся обычной ссылкой в разговоре, и ход идёт обычным
        // путём. Спрашиваем ПРО ПЛОЩАДКУ: Телемост, Zoom и Meet ведёт свой
        // сервис, Teams — мост, и «настроен ли Attendee» тут уже не ответ.
        ? (bridgeConfigured(meetingLink.provider)
            ? {
                code: meetingLink.code,
                title:
                  meetingLink.provider === 'zoom'
                    ? 'Встреча Zoom'
                    : meetingLink.provider === 'teams'
                    ? 'Встреча Microsoft Teams'
                    : meetingLink.provider === 'telemost'
                    ? 'Встреча в Телемосте'
                    : 'Встреча Google Meet',
                active: true,
              }
            : null)
        : meetingLink.provider === 'talerid'
        ? await this.talerIdRooms
            ?.info(meetingLink.code)
            .then((r) => (r && r.isActive && !r.requiresPassword
              // Комната под паролем — вход в v1 не поддержан. Карточку не
              // показываем: кнопка, которая заведомо не сработает, хуже её
              // отсутствия.
              ? { code: r.code, title: r.title || r.creatorName, active: true }
              : null))
            .catch(() => null) ?? null
        : await this.rooms!.info(meetingLink.code).catch(() => null);
      if (room?.active) {
        res.status(200);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Access-Control-Allow-Origin', '*');

        // K1b: обе вставки gated на живой аккаунт в самом SQL — как
        // saveUserMessageRow (Task 11); userId — последним параметром.
        await this.pg.query(
          `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type)
           SELECT $1, 'human', $2, $3, 'text'
           WHERE EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $4 AND u.state = 'active')`,
          [chatSessionId, agent.id, message, userId],
        );
        // Адрес входа уезжает в карточку только у Zoom: у остальных площадок
        // он выводится из кода, и дублировать его в теге незачем.
        const card = buildMeetingCard(room.code, room.title, meetingLink.provider, meetingLink.url);
        await this.pg.query(
          `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type, tokens_used)
           SELECT $1, 'ai', $2, $3, 'text', 0
           WHERE EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $4 AND u.state = 'active')`,
          [chatSessionId, agent.id, card, userId],
        );

        res.write(JSON.stringify({ type: 'begin' }) + '\n');
        res.write(JSON.stringify({ type: 'item', content: card }) + '\n');
        res.write(JSON.stringify({ type: 'end', content: card, usage: { input: 0, output: 0, total: 0 } }) + '\n');
        res.end();
        return;
      }
    }
    const histRes = await this.pg.query(
      `SELECT sender_type, content, created_at FROM custom_chat_history
       WHERE session_id = $1
       ORDER BY created_at DESC LIMIT 10`,
      [chatSessionId],
    );
    // Хвост — только после точки. Лента одна, точка не прерывает её: до точки
    // строки остаются в кабинете, но в память модели не идут. Фильтр — в JS
    // (afterReset): почему не в SQL, см. after-reset.ts.
    const recentHistory = afterReset(histRes.rows, resetAt, (r: any) => r.created_at)
      .reverse()
      .map((r: any) => ({
        type: r.sender_type === 'human' ? 'user' : 'assistant',
        content: r.content,
      }));

    // Автоприветствие вкладки, открытой до 13.11 (тикет 8cf1c5ae, см.
    // legacy-greeting.ts): отвечаем сами — без модели, без списания и без
    // записи в историю, чтобы чат остался пустым, как у нового клиента. Стоит
    // до чтения баланса: человек ничего не отправлял, и на нуле окно
    // пополнения (reason: 'no_tokens') ему показывать не за что.
    const legacyReply = legacyGreetingReply(message, recentHistory.length);
    if (legacyReply) {
      this.logger.log(`legacy-greeting: ответ без модели (assistant ${agent.id}, fresh=${fresh})`);
      res.status(200);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.write(JSON.stringify({ type: 'begin' }) + '\n');
      res.write(JSON.stringify({ type: 'item', content: legacyReply }) + '\n');
      res.write(JSON.stringify({ type: 'end', content: legacyReply, usage: { input: 0, output: 0, total: 0 } }) + '\n');
      res.end();
      return;
    }

    // Приветствие в пустом чате: только чтобы блок баланса не пугал
    // предупреждениями с первой реплики. Шлагбаум нуля оно больше не обходит
    // (тикет 8cf1c5ae): прежде такой ход шёл в модель и на нуле, списание
    // упиралось в ноль, а «Чистый лист» давал пустой чат сколько угодно раз —
    // бесплатные ходы. Автоприветствие старых вкладок отвечено выше, без модели.
    const isGreetingMsg = recentHistory.length === 0 && /привет|расскажи про себя|hello|hi$/i.test(message.trim());
    // Баланс нужен и шлагбауму, и блоку промпта — читаем один раз.
    let balance = 0;
    {
      const balRes = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1', [userId]);
      balance = Number(balRes.rows[0]?.tokens || 0);
    }
    if (balance <= 0) {
      res.status(200);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Access-Control-Allow-Origin', '*');
      const noTokensMsg = await this.noTokensReply(userId, requestLang, { storeBuild });
      res.write(JSON.stringify({ type: 'begin' }) + '\n');
      res.write(JSON.stringify({ type: 'item', content: noTokensMsg }) + '\n');
      // reason: 'no_tokens' — старые клиенты лишнее поле в событии молча
      // игнорируют; новым и e2e/мониторингу есть за что зацепиться без
      // разбора текста (находка ревью качества 02.11, S1).
      res.write(JSON.stringify({ type: 'end', content: noTokensMsg, reason: 'no_tokens', usage: { input: 0, output: 0, total: 0 } }) + '\n');
      res.end();
      return;
    }

    // Блок про баланс собирается ОДИН раз за ход и передаётся готовой строкой
    // во все пути: побочный эффект (отметка о выданном предупреждении) должен
    // случиться однократно, а тексты в путях — не разойтись.
    const balanceBlock = await this.balanceCtx.buildContextForPrompt(userId, balance, {
      isGreeting: isGreetingMsg,
      storeBuild,
      // agent.id, не сырой assistantId: для именных ассистентов (запрос по
      // имени, см. resolveAgent) и кастомных (`custom:…`) это разные формы —
      // медиана пары в forecastMessages разбирает только числовой agent.id.
      assistantId: String(agent.id),
    });


    // Все агенты кроме Маши идут через streamUniversalAgent → r.linkeon.io
    // (MCP image/video tools, code execution). Маша остаётся локально потому
    // что её метафорические карты подмешиваются регуляркой post-processing'ом
    // из metaphor_cards postgres-таблицы (см. ниже) — r.linkeon.io об этом
    // не знает.
    if (agent.id !== 3) {
      return this.streamUniversalAgent(
        userId, message, String(assistantId), String(agent.id),
        recentHistory, profileText, res,
        agent.name, agent.description || '', agent.system_prompt || '',
        req, fresh, chatSessionId, requestLang, clientTz, balanceBlock,
        agent.category, probe, ui, storeBuild, resetAt, turnAt,
      );
    }

    // Build system prompt with platform context + profile.
    // Use display_name instead of the internal name so the assistant introduces
    // coworkers with their human-friendly names.
    // Объявляем до запроса коллег: имена и описания тянем уже на языке
    // пользователя, иначе ассистент предложит переключиться на «Машу»
    // кириллицей посреди испанского ответа.
    const userLanguage = await this.language.resolveUserLanguage(userId, requestLang);

    // Коллеги — тем же запросом, что у релея (coworkers.ts): только те, кого
    // пользователь может выбрать. Раньше здесь брались ВСЕ строки таблицы, а
    // при первом приветствии Маша перечисляет коллег — в приветствие попадали
    // выключенные ассистенты и служебный «Линкеон».
    // Что делать с чужой областью — то же правило, что у релея (colleagues-rule.ts).
    const otherAgents = (await loadCoworkers(this.pg, agent.id, userLanguage))
      .map((a) => `${a.display_name} — ${a.description}`)
      .join(', ');

    const platformContext = `ТЫ — ${agent.name}, ${agent.description || 'ассистент'}. Всегда представляйся именно этим именем.

О КОНТЕКСТЕ И ПЛАТФОРМЕ
Ты работаешь в LINKEON.IO — нейросети для роста и развития бизнеса. Здесь ИИ помогает, люди направляют, а партнёры ускоряют рост бизнеса. Платформа соединяет предпринимателей с ИИ-ассистентами и помогает находить партнёров через Нетворкинг.
Ты — в чате с ассистентами. Другие ассистенты: ${otherAgents}. Предложи переключиться в левом верхнем углу.
${colleaguesRule(agent.category)}
При первом приветствии кратко представься и упомяни других ассистентов. Используй только текст без таблиц.
Картинки и видео ты в этом чате не генерируешь: таких инструментов у тебя нет (метафорические карты — другое дело, их показывает платформа). Если просят нарисовать или сгенерировать картинку, сделать видео или ролик — честно скажи, что сама этого не сделаешь, и предложи вкладки «Изображения» и «Видео» в разделе «Студия» либо переключиться на другого ассистента: у них такие инструменты есть. Никогда не пиши, что картинка или видео готовы или вот-вот будут.

${platformGuide(userLanguage, { store: storeBuild, helpTool: LINKEON_HELP_CLI_TOOL_NAME, initiative: true })}`;

    // Стабильная часть (одинаковая между вызовами для одного агента) — кэшируется.
    // Волатильную (profileText) кладём ПОСЛЕ кэша, иначе изменение профиля юзера ломает префикс.
    const stableSystemPrompt = `${platformContext}\n\n${agent.system_prompt || ''}\n\n${ANSWER_FIRST_RULE}

${MEETING_HONESTY_RULE}

${RESPONSE_STYLE_RULE}
${LanguageService.buildDirective(userLanguage)}`;

    const profilingBlocks: RelayProfilingBlocks = {};
    const allowedProfileText = await this.profileTextForPrompt(userId, profileText);
    let volatileSystemPrompt = allowedProfileText
      ? `\n\n--- Профиль пользователя ---\n${allowedProfileText}`
      : '';
    if (allowedProfileText) {
      profilingBlocks.personal = relayProfilingInsertion(volatileSystemPrompt, 0);
    }
    if (this.businessProfile) {
      try {
        // Маша — personal, получит строку-резюме, а не полную карточку.
        const biz = (await automaticProfilingAllowed(this.pg, userId))
          ? await this.businessProfile.renderForPrompt(userId, agent.category)
          : '';
        if (biz) {
          const businessBlock = `\n\n${biz}`;
          const businessBlockStart = volatileSystemPrompt.length;
          volatileSystemPrompt += businessBlock;
          profilingBlocks.business = relayProfilingInsertion(volatileSystemPrompt, businessBlockStart);
        }
      } catch (e: any) {
        this.logger.warn(`business profile injection failed (Маша): ${e?.message}`);
      }
    }
    // Cross-agent active tasks (см. TasksService.buildContextForPrompt).
    // fresh (пинг): прошлые задачи в промпт не тянем. После точки «Чистого
    // листа» — только задачи, созданные после неё.
    if (this.tasksService && !fresh) {
      try {
        const tasksCtx = await this.tasksService.buildContextForPrompt(userId, message, { since: resetAt });
        if (tasksCtx) volatileSystemPrompt += `\n\n${tasksCtx}`;
      } catch (e: any) {
        this.logger.warn(`tasks context injection failed (Маша): ${e?.message}`);
      }
    }
    if (balanceBlock) {
      volatileSystemPrompt += `\n\n${balanceBlock}`;
    }

    // Требование ответить на нужном языке — САМОЙ последней строкой, после
    // всего волатильного блока.
    //
    // Директива живёт внутри stableSystemPrompt (её часть кэшируется), но за
    // ней приклеиваются профиль, задачи и баланс — всё по-русски. Модель
    // читает язык последних строк как образец, и Роман снова начал отвечать
    // по-русски аккаунту с language=en, хотя директива на месте. Дублируем
    // короткую строку в самый конец: она короткая и кэш префикса не ломает.
    const replyLanguageTail =
      `\n\n${LANGUAGE_REPLY_LINE[userLanguage] || LANGUAGE_REPLY_LINE[DEFAULT_LANGUAGE]}\n`;

    // Build messages array
    const llmMessages: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const msg of recentHistory) {
      llmMessages.push({ role: msg.type === 'user' ? 'user' : 'assistant', content: msg.content });
    }
    llmMessages.push({ role: 'user', content: message });

    // Set streaming headers
    res.status(200);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Access-Control-Allow-Origin', '*');

    // Маша-only путь (agent.id === 3): остальные агенты выше уже ушли в streamUniversalAgent.
    // Один вызов ClaudeCli (OAuth), потом post-processing для инжекта метафорической карты,
    // потом single 'item' + 'end' событие. Без streaming и без CHAT_TOOLS; из инструментов —
    // только продукты пользователя (MCP, см. ниже).
    res.write(JSON.stringify({ type: 'begin' }) + '\n');

    let inputTokens = 0;
    let outputTokens = 0;
    let rawText = '';
    let costUsd = 0;
    const turnStartedAt = Date.now();

    // Собираем prompt: история + текущая реплика. System-промпт (в вызове CLI
    // ниже) уже включает platformContext + agent.system_prompt + правило
    // ответа + profileText + tasks ctx.
    const priorTurns = llmMessages
      .slice(0, -1) // last is current message — добавляем отдельно как USER
      .map(m => `${m.role.toUpperCase()}: ${m.content}`)
      .join('\n\n');
    const fullPrompt = priorTurns ? `${priorTurns}\n\nUSER: ${message}` : `USER: ${message}`;

    // Инструмент продуктов пользователя — сайты и боты, размещённые в Линкеоне.
    // Решение владельца (26.09.2026): у Маши в вебе он есть ВСЕГДА — пользователь
    // веба владеет своими продуктами. Веб-ассистенты получают его через релей
    // (productsRelayFields), Маша — локальным CLI: тот же /webhook/mcp/products
    // по loopback, токен этого пользователя с каналом web — правки ложатся в
    // product_turns с channel='web'. Токен уходит в файл конфига 0600, не в argv.
    const productsTurn = randomUUID();
    const products = productsCliMcp(userId, 'web', { lang: userLanguage, client: clientKind(storeBuild, ui), agent: 'staff', turn: productsTurn });
    // Звали ли в этом ходе инструмент продуктов — от этого зависит карта ниже.
    let usedProductsTool = false;
    // Комментарии к загрузкам (note_file) — только при включённой памяти
    // загрузок: без флага точка продуктов инструмент не показывает, а блок про
    // него в промпте обещал бы то, чего нет.
    const uploadNotesOn = process.env.CHAT_UPLOADS_ENABLED === 'true';
    // Память загрузок — тот же блок, что получают ассистенты релея
    // (uploadContextBlock): id, имя, вид, дата, комментарий и подписанная
    // ссылка. Ключ — сырой ключ сессии Postgres этого хода (chatSessionId):
    // у живого человека это основная лента `<userId>_3`, и файлы до точки
    // «Чистого листа» отсекает точка (resetAt) — тем же фильтром, что хвост
    // переписки выше и путь релея (spec 2026-11-17-context-reset). Без точки
    // память загрузок вернула бы ассистенту старые файлы после «Чистого
    // листа». Изолированная fresh-сессия осталась только у пингов, а пинги
    // мониторинга блок не везут — как на пути релея. Флаг, отсутствие реестра
    // и сбой БД разбирает сам uploadContextBlock: во всех трёх случаях пустая
    // строка.
    const mashaUploadContext = probe
      ? ''
      : await this.uploadContextBlock(userId, chatSessionId, undefined, resetAt);

    // Ход в полёте — тот же учёт, что у пути релея: deploy.sh перед рестартом
    // ждёт /chat/active-streams до нуля, фронт спрашивает /chat/active-turn.
    // С инструментом ход Маши идёт минутами (правка ждёт исхода внутри вызова),
    // и рестарт посреди него убивал бы ответ, а правка продукта тихо доезжала
    // бы сама. Инкремент — внутри try, декремент — в finally: парные при любом
    // исходе.
    const turnKey = `${userId}_${assistantId}`;
    // Пинги снимаются в finally. Пинг, успевший уйти между ответом CLI и item
    // (пока подбирается карта), клиенты пропускают; после end таймер не
    // вклинится — запись end и finally идут синхронно.
    let ping: NodeJS.Timeout | null = null;
    // Метка этого хода (openTurn/closeTurn) — см. комментарий у openTurn: снять
    // отметку в finally можно только если она ещё своя, а не уже переписана
    // новым ходом по той же паре.
    let turnMark: number | null = null;
    try {
      this.activeStreams++;
      turnMark = this.openTurn(turnKey, turnStartedAt);
      // Пока думает CLI, клиенту не уходит ничего до самого ответа — а это минуты.
      // Flutter-клиент (Dio receiveTimeout 60 с) рвал такой ход ошибкой. Пинг —
      // той же формы, что у релея: {"type":"ping"} без content/text/delta, его
      // пропускают и веб (ChatInterface), и Flutter (parseChatChunk).
      const PING_MS = 20_000;
      ping = setInterval(() => {
        try { res.write(JSON.stringify({ type: 'ping' }) + '\n'); } catch { /* клиент ушёл — ход доводим */ }
      }, PING_MS);

      try {
        // Модель ответов: личный выбор (админка) или общий рубильник; проба — только Claude.
        const mashaRoute = await resolveAnswerProvider(probe, userId, this.llmProvider);
        const dispatchProfilingAllowed = await automaticProfilingAllowed(this.pg, userId);
        const dispatchVolatileSystemPrompt = dispatchProfilingAllowed
          ? volatileSystemPrompt
          : stripRelayProfilingBlocks(volatileSystemPrompt, profilingBlocks);
        const r = await this.claudeCli.textWithCost(fullPrompt, {
          // Блок про продукты встаёт ДО волатильной части и хвоста языка:
          // требование языка обязано остаться последней строкой (см.
          // replyLanguageTail выше), а блок написан по-русски.
          // Правило карточек — только клиенту, который их рисует; до хвоста
          // языка, который обязан остаться последним.
          // Блок загрузок — после волатильной части (подписи чеканятся каждый
          // ход, стабильную часть они не трогают; отдельного кэшируемого
          // system у CLI нет — см. uploadContextBlock) и до хвоста языка,
          // который обязан остаться последней строкой.
          system: stableSystemPrompt + `\n\n${products.promptBlock}\n\n${FIND_FILES_CLI_PROMPT}` +
            (uploadNotesOn ? `\n\n${NOTE_FILE_CLI_PROMPT}` : '') + `\n\n${OPEN_PAGE_CLI_PROMPT}` +
            (ui.ask ? `\n\n${ASK_RULE}` : '') + dispatchVolatileSystemPrompt +
            (mashaUploadContext ? `\n\n${mashaUploadContext}` : '') + replyLanguageTail,
          // Модель Маши — общая с остальным чатом, см. common/chat-model.ts
          // (там же цена решения: пин не даунгрейдится при исчерпании лимита, и
          // как откатиться через env без выката). Биллинг юзеру идёт от costUsd.
          // Пинг мониторинга уходит на haiku: проверяется живость пути, а не
          // качество ответа, и разница в цене хода — порядок.
          model: probe ? PROBE_MODEL : CHAT_MODEL,
          // Пинг мониторинга меряет путь Claude — без запасных.
          noFallback: probe,
          ...cliProviderOption(mashaRoute),
          // Бюджет хода — общий с релеем. Правка ждёт исхода внутри вызова
          // инструмента до PRODUCT_TOOL_WAIT_MS (2.5 мин) и может позвать его
          // повторно; прежние 90 с убивали бы CLI посреди ожидания — правка уже
          // поставлена и идёт, а Маша отвечает «временные проблемы со связью».
          // Потолок ожидания выведен из этой же константы (relay-budget.ts),
          // поэтому разъехаться они не могут.
          timeoutMs: RELAY_TURN_BUDGET_MS,
          mcpServers: products.mcpServers,
          // Автоодобрение — ровно инструменты точки продуктов. Встроенные тулы у Маши
          // по-прежнему выключены (tools не задан → `--tools ""`).
          // + поиск файлов прошлых разговоров (find-files.tool.ts) — у TG-бота
          // его нет; + сообщить в поддержку (src/problem-report) — есть у обоих;
          // + справка о Linkeon (platform-kb).
          // + комментарий к загрузке (note-file.tool.ts) — только при флаге
          // CHAT_UPLOADS_ENABLED, как и на самой точке.
          // + страница по ссылке (chat/web-page/open-page.tool.ts): скачивает
          // бэкенд через safeGet, у самой Маши сети по-прежнему нет.
          allowedTools: `${products.toolName},${FIND_FILES_CLI_TOOL_NAME}${uploadNotesOn ? `,${NOTE_FILE_CLI_TOOL_NAME}` : ''},${OPEN_PAGE_CLI_TOOL_NAME},${REPORT_PROBLEM_CLI_TOOL_NAME},${LINKEON_HELP_CLI_TOOL_NAME}`,
          // onProgress переводит CLI в stream-json: только так видно, звали ли
          // инструмент продуктов в этом ходе (итог в формате json этого не несёт).
          onProgress: (ev) => {
            // Карта не подмешивается и к ходу с поиском файлов или с сообщением в
            // поддержку: «карточка», «картинка» о найденных файлах, «не проходит
            // оплата картой» в жалобе — не повод вешать метафорическую карту;
            // и к ходу со справкой: вопрос о платформе — не повод для метафорической карты.
            if (ev.kind === 'tool_use' && (ev.name === products.toolName || ev.name === FIND_FILES_CLI_TOOL_NAME || ev.name === NOTE_FILE_CLI_TOOL_NAME || ev.name === OPEN_PAGE_CLI_TOOL_NAME || ev.name === REPORT_PROBLEM_CLI_TOOL_NAME || ev.name === LINKEON_HELP_CLI_TOOL_NAME)) usedProductsTool = true;
            // Шаг работы для клиента, который его рисует. Аргументов onProgress
            // не отдаёт — хватает имени: у Маши только инструменты точки продуктов.
            // Для новых инструментов понадобится input — onProgress его не отдаёт.
            //
            // writableEnded: claude CLI при таймауте убивает процесс SIGTERM'ом,
            // но обработчик stdout продолжает разбирать буфер и звать onProgress
            // ПОСЛЕ того, как res уже закрыт (ход завершился ответом об ошибке).
            // res.write после res.end() кидает асинхронную 'error' на res, а не
            // синхронное исключение — try/catch здесь её не поймает.
            if (ui.activity && ev.kind === 'tool_use' && !res.writableEnded) {
              const step = toActivity(ev.name, '', { userId });
              if (step) {
                try { res.write(JSON.stringify(step) + '\n'); } catch { /* клиент ушёл — ход доводим */ }
              }
            }
          },
        });
        rawText = r.text || '';
        // Курс общий со всеми путями, которые едят ёмкость подписки Claude —
        // см. common/billing-rates.ts. Кладём всё в outputTokens (split
        // input/output здесь не информативен — берём суммарную стоимость).
        outputTokens = Math.ceil(r.costUsd * SEAT_TOKENS_PER_USD);
        costUsd = r.costUsd;
        this.logger.log(`Маша claude CLI: cost=$${r.costUsd.toFixed(4)} tokens=${outputTokens}`);
      } catch (e: any) {
        this.logger.error(`Маша claude CLI error: ${e.message}`);
        rawText = 'Извините, временные проблемы со связью. Попробуйте ещё раз через минуту.';
      }

      // Clean and post-process the full response
      let fullText = this.stripToolTags(rawText);

      // Маша иногда говорит «вот карта», «вытяни карту» — backend ловит regex'ом
      // и подвешивает реальную карту из metaphor_cards (postgres). LLM сама про
      // URL не знает, она просто описывает образ.
      //
      // Ход, где звали инструмент продуктов, карту не получает: в разговоре о
      // сайте «картинку», «карточку товара», «карту сайта» говорят постоянно, и
      // широкое /карт/ цепляло бы к отчёту о правке случайную карту (попутно
      // меняя game_sessions в getRandomMetaphorCard).
      const cardPattern = /(?:get_metaphor_card|images\.linkeon\.io|image_url|вот.*карт|первая карта|следующая карта|покажу.*карт|новая карта|вытяни.*карт|твоя карта|вот она|карту для тебя|достаю карту|тяну карту|открываю карту|Что ты видишь на этой карте|Какие чувства.*вызывает)/i;
      const cardMatch = !usedProductsTool && (cardPattern.test(rawText) || /карт/i.test(rawText));
      if (cardMatch) {
        try {
          const cardUrl = await this.getRandomMetaphorCard(userId);
          if (cardUrl) {
            fullText = `${fullText.trim()}\n\n![Метафорическая карта](${cardUrl})`;
          }
        } catch (e: any) {
          this.logger.error(`Metaphor card error: ${e.message}`);
        }
      }

      // Модели нельзя доверять печатать блок product-action самой: она видит
      // старые блоки в истории и знает actionId из результата инструмента —
      // могла бы скопировать чужой/просроченный блок или повторить свежий
      // второй раз. Чистим ответ ПЕРЕД тем, как сервер допишет свой (или не
      // допишет вовсе, если действий за этот ход нет).
      fullText = stripProductActionBlocks(fullText);
      try {
        const taken = (await this.productActions?.takeForTurn(userId, productsTurn, new Date(turnStartedAt), 'web')) ?? [];
        fullText += productActionTail(taken, ui.cards, userLanguage);
      } catch (e: any) {
        this.logger.warn(`product action attach failed: ${e.message}`);
      }

      const tokensUsed = inputTokens + outputTokens;
      res.write(JSON.stringify({ type: 'item', content: fullText }) + '\n');
      res.write(JSON.stringify({ type: 'end', content: fullText, usage: { input: inputTokens, output: outputTokens, total: tokensUsed } }) + '\n');
      res.end();

      // Async: save to DB and consolidate profile after response sent
      setImmediate(async () => {
        try {
          const tokensUsed = inputTokens + outputTokens;
          await this.saveChatHistory(userId, String(assistantId), message, fullText, tokensUsed, fresh ? chatSessionId : undefined);
          await this.addTokenTask(userId, inputTokens, outputTokens, String(agent.id), {
            costUsd: Number(costUsd.toFixed(4)),
            source: 'cost', // у этого пути сырого usage нет — только total_cost_usd от CLI
            durationMs: Date.now() - turnStartedAt,
            replyChars: fullText.length,
          });
          // «Дорогой ход» и сторож роста стоимости — как в остальных путях
          // веб-чата (спека 2026-10-14-cost-growth-alert, дополнение 15.10).
          // Ход без --resume: накопления стоимости сессии здесь нет, смысл —
          // дорогие ходы и честно дорожающие длинные разговоры. Сбой CLI даёт
          // ход с нулём — сторож отбрасывает его сам.
          const masha = { tokens: tokensUsed, usd: costUsd, note: `cost=$${costUsd.toFixed(4)} (локальный CLI)` };
          // Алерт сбоку от хода: весь хвост ниже — в одном try/catch, и его
          // исключение молча пропустило бы сторож, профиль, задачи и бизнес-карточку.
          await this.alertExpensiveTurn(userId, String(assistantId), masha, tokensUsed)
            .catch((e: any) => this.logger.warn(`Маша: алерт «Дорогой ход» упал: ${e?.message}`));
          void this.costGrowth?.recordTurn(
            { kind: 'chat', userId, assistantId: String(assistantId), assistantName: agent.name },
            masha,
            { balance: () => this.getTokenBalance(userId) },
          );
          // Extract profile entities from conversation — всегда, и у пинга (fresh)
          // тоже. Ход после точки «Чистого листа» — обычный разговор: профиль,
          // задачи и бизнес-карточка из него извлекаются как обычно.
          if (this.neo4j) {
            await this.neo4j.consolidateFromChat(userId, String(assistantId), message, fullText);
          }
          // Operational task memory (cross-agent). В fresh-режиме (пинг)
          // выключено: проверка живости не должна порождать боковых задач.
          // turnAt — момент хода, а не этой фоновой записи (см. начало streamChat).
          if (this.tasksService && !fresh) {
            try { await this.tasksService.extractFromTurn(userId, String(assistantId), message, fullText, turnAt); } catch {}
          }
          // Бизнес-карточка наполняется тем же поводом, что и задачи, но своим
          // вызовом: у извлечения задач нет тестов, и подселять к нему вторую
          // задачу — значит не заметить его просадку.
          if (this.businessProfile && !fresh) {
            try { await this.businessProfile.extractFromTurn(userId, String(assistantId), message, fullText); } catch {}
          }
        } catch (e) {
          this.logger.error(`Post-chat save error: ${e.message}`);
        }
      });
    } finally {
      if (ping) clearInterval(ping);
      this.activeStreams--;
      if (turnMark !== null) this.closeTurn(turnKey, turnMark);
    }
  }

  /**
   * Быстрый heuristic: распознать явную просьбу сгенерировать картинку или видео.
   * Используется для Романа, чтобы такие запросы шли по нашей медиа-цепочке, а не во внешний воркер.
   */
  private detectMediaIntent(message: string): 'image' | 'video' | 'edit' | null {
    const m = (message || '').toLowerCase();
    if (/(созда[йи]|сгенериру[йи]|сделай|нарисуй|анимируй|ожив[иь])\s*[^.\n]{0,80}\b(видео|ролик|анимаци|клип)/i.test(m)
        || /(make|generate|create)\s+[^.\n]{0,50}\bvideo\b/i.test(m)) {
      return 'video';
    }
    if (/(нарисуй|созда[йи]|сгенериру[йи]|сделай)\s*[^.\n]{0,80}\b(картинк|изображени|постер|иллюстраци|логотип|рисунок|арт|фото)/i.test(m)
        || /(draw|generate|create|make)\s+[^.\n]{0,50}\b(image|picture|illustration|poster)\b/i.test(m)) {
      return 'image';
    }
    // Edit intent — only trigger when referring to existing image (фон/цвет/надпись etc.)
    if (/(поменяй|замени|измени|убери|добавь|отредактируй|перекрась|дорисуй)\s+[^.\n]{0,60}\b(фон|цвет|небо|текст|надпись|лицо|стиль|шапк|очки|одежд|персонаж|объект|картинк|изображен|фото)/i.test(m)
        || /сделай\s+[^.\n]{0,40}\b(темнее|светлее|ярче|контрастн|чёрно-бел|чернобел|красн|син|зелён|жёлт|закатн|вечерн)/i.test(m)) {
      return 'edit';
    }
    // Compose intent
    if (/(объедини|соедини|совмести|скомбинируй|скомпону[йи])\s+[^.\n]{0,60}\b(картин|изображен|фото)/i.test(m)
        || /(возьми|помести|вставь)\s+[^.\n]{0,80}\b(из\s+(перв|втор|трет)|с\s+(перв|втор)|фото|картин)/i.test(m)) {
      return 'edit';
    }
    return null;
  }

  private extractYouTubeIds(text: string): string[] {
    const ids = new Set<string>();
    const patterns = [
      /(?:youtube\.com\/watch\?[^\s]*?v=)([a-zA-Z0-9_-]{11})/g,
      /(?:youtu\.be\/)([a-zA-Z0-9_-]{11})/g,
      /(?:youtube\.com\/(?:embed|shorts|v)\/)([a-zA-Z0-9_-]{11})/g,
    ];
    for (const re of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) ids.add(m[1]);
    }
    return Array.from(ids).slice(0, 2); // cap to 2 videos per message
  }

  private async fetchYouTubeTranscript(videoId: string): Promise<string | null> {
    try {
      const { YoutubeTranscript } = require('youtube-transcript');
      const items = await YoutubeTranscript.fetchTranscript(videoId);
      if (!Array.isArray(items) || items.length === 0) return null;
      const text = items.map((x: any) => x.text).join(' ').replace(/\s+/g, ' ').trim();
      return text.length > 0 ? text.slice(0, 20000) : null; // cap at ~20k chars
    } catch (e: any) {
      this.logger.warn(`YouTube transcript fetch failed for ${videoId}: ${e.message}`);
      return null;
    }
  }

  private async streamUniversalAgent(
    userId: string,
    message: string,
    assistantId: string,
    agentId: string,
    recentHistory: { type: string; content: string }[],
    profileText: string,
    res: Response,
    agentName: string = 'Роман',
    agentDescription: string = '',
    agentSystemPrompt: string = '',
    req?: Request,
    fresh: boolean = false,
    freshSessionId?: string,
    // Подсказка языка из тела запроса — см. streamChat и resolveUserLanguage.
    requestLang?: string,
    // Часовой пояс клиента (IANA) — см. streamChat.
    clientTz?: string,
    // Готовый блок про баланс (см. BalanceContextService). Собран в streamChat,
    // сюда приезжает строкой: пересобирать его здесь нельзя — отметка о
    // предупреждении встала бы дважды за ход.
    balanceBlock?: string,
    // Категория агента (business/personal/assistant) — решает, какую версию
    // карточки бизнеса вставлять ниже. См. BusinessProfileService.renderForPrompt.
    agentCategory?: string | null,
    // Пинг мониторинга (smoke / synthetic-runner), а не живой пользователь.
    // Такой ход просит у релея дешёвую модель: ответ «ок» на Opus стоит те же
    // ~47k контекста, что и настоящая консультация. Флаг приходит только от
    // тестовых аккаунтов — см. chat.controller.ts.
    probe: boolean = false,
    // Шаги работы и карточки вопросов — см. streamChat.
    ui: ClientUi = NO_CLIENT_UI,
    // Сборка из стора — для справки и карты (см. streamChat, client-kind.ts).
    storeBuild: boolean = false,
    // Точка «Чистого листа» — собрана в streamChat (spec 2026-11-17-context-reset).
    resetAt: Date | null = null,
    // Момент хода — для created_at задач, извлечённых из него в фоне (см. streamChat).
    turnAt: Date = new Date(),
  ): Promise<void> {
    const AGENT_URL = process.env.AGENT_URL || 'https://r.linkeon.io';

    // Идемпотентность: если идентичный запрос уже «в полёте» или только что
    // завершился — не гоняем агента и не списываем токены второй раз. Повтор
    // после новой точки «Чистого листа» — не дубль (см. dupKey).
    const dkey = this.dupKey(userId, assistantId, message, resetAt);
    {
      const nowTs = Date.now();
      const ex = this.inflight.get(dkey);
      const blocked = ex && (
        (ex.state === 'running' && nowTs - ex.ts < this.DEDUP_RUNNING_TTL_MS) ||
        (ex.state === 'done' && nowTs - ex.ts < this.DEDUP_COOLDOWN_MS)
      );
      if (blocked) {
        this.logger.log(`dedup: duplicate send skipped for ${userId}_${assistantId} (state=${ex!.state})`);
        this.events?.track('chat_quality', {
          userId, sessionId: `${userId}_${assistantId}`,
          props: { assistant_id: assistantId, deduped: true },
        });
        res.status(200);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const note = ex!.state === 'running'
          ? 'Секунду — я ещё обрабатываю ваш предыдущий такой же запрос. Ответ появится здесь, не отправляйте повторно.'
          : 'Этот запрос я только что обработал — ответ выше. Если нужно заново, немного переформулируйте.';
        try {
          res.write(JSON.stringify({ type: 'begin' }) + '\n');
          res.write(JSON.stringify({ type: 'item', content: note }) + '\n');
          res.write(JSON.stringify({ type: 'end', content: note, usage: { input: 0, output: 0, total: 0 } }) + '\n');
          res.end();
        } catch {}
        return;
      }
      this.inflight.set(dkey, { state: 'running', ts: nowTs });
    }

    // Сообщение юзера — в историю СРАЗУ, не в конце стрима. Иначе: юзер пишет,
    // переключается на другого ассистента, возвращается до конца стрима (30-60с) —
    // истории хода ещё нет, его сообщение «исчезло» (жалоба 2026-07-17).
    // AI-строка допишется в persistResponse по завершении.
    let userMsgPersisted = false;
    try {
      await this.saveUserMessageRow(userId, assistantId, message, fresh ? freshSessionId : undefined);
      userMsgPersisted = true;
    } catch (e: any) {
      this.logger.warn(`early user-msg persist failed (fallback to end-of-stream): ${e.message}`);
    }

    // Client disconnect tracking — backend keeps reading r.linkeon.io even if frontend bails.
    let clientDisconnected = false;
    if (req) {
      req.on('close', () => {
        clientDisconnected = true;
        this.logger.log(`client disconnected for session ${userId}_${assistantId}, but continuing stream`);
      });
    }

    // Пинг клиенту на долгом ходе (client-ping.ts): заводится в начале хода,
    // в try ниже, а тишину отсчитывает каждая строка, ушедшая через safeWrite.
    let clientPing: ClientPing | null = null;

    // Safe res.write — drops writes after client disconnect, never throws upward.
    const safeWrite = (payload: any) => {
      if (clientDisconnected) return;
      try {
        res.write(JSON.stringify(payload) + '\n');
        clientPing?.touch();
      } catch {
        clientDisconnected = true;
      }
    };

    // Язык профиля читается один раз на запрос; фолбэк внутри — русский.
    const userLanguage = await this.language.resolveUserLanguage(userId, requestLang);

    // Build context from profile + history
    //
    // Промпт делится на ТРИ части, и деление здесь не косметическое:
    //
    //   stablePrefix — identity, персона из БД, коллеги. Постоянно для всей
    //     сессии: её ключ это "<телефон>_<агент>_<язык>", при смене ассистента
    //     или языка заводится другая сессия. Уходит отдельным полем в
    //     --system-prompt релея, где отправляется один раз и кэшируется.
    //   historyBlock — хвост переписки. Релей вставит его ТОЛЬКО если стартует
    //     без --resume; в resumed-сессии история уже есть, и копия в теле
    //     реплики — дословный дубликат.
    //   contextPrefix — всё, что реально меняется от хода к ходу: время,
    //     транскрипты, профиль, задачи, баланс, форма ответа, язык.
    //
    // Замер, из-за которого это сделано (сессия 79030169187_12_ru, 44 реплики,
    // 25–30.08.2026): 813 435 символов в user-сообщениях, из них 5 364 (0.7%) —
    // собственно текст пользователя, а 808 071 (99.3%) — повтор трёх первых
    // блоков, ≈252k токенов. Контекст рос не от истории разговора, а от того,
    // что постоянный текст переклеивался в каждый ход отдельной копией.
    //
    // Identity, персона, коллеги, профиль, карточка бизнеса — общий сборщик с
    // ходом, в котором пришли вложения: сессия на релее у них одна.
    const profilingBlocks: RelayProfilingBlocks = {};
    let stablePrefix = await this.buildRelayStablePrefix({
      agentId, agentName, agentDescription, agentSystemPrompt, agentCategory,
      userId, userLanguage, profileText, ask: ui.ask, storeBuild, profilingBlocks,
    });

    // Пер-ходовая часть. Пустая строка, а не identity-блок: тот уехал в stablePrefix.
    let contextPrefix = '';

    // Память загрузок текущей сессии (spec 2026-11-13-chat-upload-memory):
    // при ротации релей вырезает блок `User uploaded files` из переносимого
    // хвоста, поэтому каждый текстовый ход восстанавливает последние загрузки
    // из реестра chat_uploads — имя и короткоживущая подписанная ссылка.
    // ТОЛЬКО пер-ходовая часть (ниже, перед формой ответа): подписи чеканятся
    // заново каждый ход, и в stablePrefix они сломали бы кэш системного
    // промпта релея. Пинги мониторинга (probe) блок не везут — это не живой
    // разговор (та же логика, что у гостевой приписки).
    let uploadContext = '';
    if (!probe) {
      // Сырой ключ сессии Postgres (custom_chat_history, chat_uploads), а не
      // ключ релея с языковым суффиксом — тот же, что у saveUserMessageRow.
      const rawSessionId = fresh && freshSessionId
        ? freshSessionId
        : `${userId}_${assistantId}`;
      uploadContext = await this.uploadContextBlock(userId, rawSessionId, undefined, resetAt);
    }

    // Текущее время ГЛАЗАМИ ПОЛЬЗОВАТЕЛЯ. Без этого модель считает время по UTC
    // сервера: 11.08 пользовательница из ЯНАО (UTC+5) написала «я тебе в 19:44
    // файлы направляю», ассистент видел у себя 14:44, и разницу в пять часов ему
    // пришлось разбирать с ней вручную посреди рабочего разговора. Сроки, дедлайны
    // и «сегодня/завтра» до этой правки тоже считались от чужого времени.
    //
    // Пояс берём только из запроса и молча пропускаем блок, если фронт его не
    // прислал или прислал мусор: показать заведомо чужое время хуже, чем никакое.
    if (clientTz && /^[A-Za-z]+\/[A-Za-z0-9_+\-\/]+$/.test(clientTz)) {
      try {
        const now = new Date();
        const local = new Intl.DateTimeFormat('ru-RU', {
          timeZone: clientTz,
          dateStyle: 'full',
          timeStyle: 'short',
        }).format(now);
        contextPrefix +=
          `--- Время пользователя ---\n` +
          `Сейчас у пользователя: ${local} (часовой пояс ${clientTz}).\n` +
          `Считай «сегодня», «завтра», сроки и дедлайны от ЭТОГО времени, а не от своего системного.\n\n`;
      } catch (e: any) {
        // Незнакомый Intl пояс — не повод ронять ход.
        this.logger.warn(`не удалось отформатировать время для пояса ${clientTz}: ${e?.message}`);
      }
    }

    // YouTube transcripts — fetch on our side and inject; remote agent has no YouTube parsing.
    const ytIds = this.extractYouTubeIds(message);
    if (ytIds.length > 0) {
      const transcripts: string[] = [];
      for (const id of ytIds) {
        const t = await this.fetchYouTubeTranscript(id);
        if (t) transcripts.push(`Транскрипт YouTube видео https://www.youtube.com/watch?v=${id} (язык — оригинальный, авторские субтитры):\n${t}`);
      }
      if (transcripts.length > 0) {
        contextPrefix += transcripts.join('\n\n---\n\n') + '\n\n';
      }
    }

    // Активные задачи пользователя (cross-agent) — топ-5 по релевантности
    // к текущей реплике. Юзер видит ассистентов как продолжающих контекст
    // незаконченных дел, а не отвечающих с нуля. fresh (пинг) — не тянем;
    // после точки «Чистого листа» — только задачи, созданные после неё.
    if (this.tasksService && !fresh) {
      try {
        const tasksCtx = await this.tasksService.buildContextForPrompt(userId, message, { since: resetAt });
        if (tasksCtx) contextPrefix += tasksCtx + '\n';
      } catch (e: any) {
        this.logger.warn(`tasks context injection failed: ${e?.message}`);
      }
    }
    if (balanceBlock) {
      contextPrefix += balanceBlock + '\n';
    }
    // Проба без входа (src/guest-trial): с этим ассистентом человек говорил до
    // входа, а сессия релея возобновится без той переписки. Приписка разовая и
    // в историю не пишется. Пинги мониторинга (probe) — не настоящий разговор,
    // не трогаем.
    //
    // Читаем (peek), НЕ списываем здесь: списание (dropGuestCarry) — только из
    // успешной ветки persistResponse, ниже по ходу. Если списать прямо тут,
    // то и наш же тайм-аут ожидания (зомби-промис дозвонится до Redis позже и
    // решит, что приписку пора стереть), и сбой похода к релею (сеть, 5xx,
    // протухшая сессия) — оба варианта потеряли бы пересказ навсегда, хотя
    // человек его так и не увидел. А это ровно первый разговор после
    // регистрации. Redis при недоступности висит — ждём не дольше
    // GUEST_CARRY_READ_TIMEOUT_MS, это горячий путь КАЖДОГО хода, не только
    // гостевых.
    //
    // Приписка гостевой пробы старше любой точки «Чистого листа» (проба — до
    // входа) — после точки её не тянем и не стираем.
    let guestCarryConsumed = false;
    if (this.redis && !fresh && !probe && !resetAt) {
      const carry = await withTimeout(
        peekGuestCarry(this.redis, userId, assistantId),
        GUEST_CARRY_READ_TIMEOUT_MS,
      ).catch((e: any) => {
        this.logger.warn(`guest-carry: чтение не удалось (${userId}_${assistantId}): ${e?.message}`);
        return null;
      });
      if (carry) {
        contextPrefix += carry + '\n\n';
        guestCarryConsumed = true;
        this.logger.log(`guest-carry: приписка добавлена в контекст (${userId}_${assistantId}, ${carry.length} симв.)`);
      }
    }
    // История уходит ОТДЕЛЬНЫМ полем, а не в тело реплики: релей вставит её
    // только когда стартует без --resume. При обычном resume Claude-сессия уже
    // содержит всю переписку, и этот блок был её вторым, дословным экземпляром —
    // 309k символов из 813k в замеренной сессии.
    const historyBlock = this.renderHistoryBlock(recentHistory);

    // Базовый ключ — чистая функция от userId/assistantId/userLanguage/fresh и
    // точки «Чистого листа» (новая точка — новая Claude-сессия без старой памяти).
    // Отдельный no-profiling ключ не даёт возобновить контекст, где профиль уже
    // был; при повторном разрешении исходная сессия остаётся доступной.
    const baseRelaySid = relaySessionKey(
      userId, assistantId, userLanguage, fresh ? freshSessionId : undefined, resetAt,
    );
    let relaySid = relaySessionForProfiling(
      baseRelaySid,
      await automaticProfilingAllowed(this.pg, userId),
    );

    // Сообщение посреди идущего хода той же сессии релея пре-эмптит его —
    // скажем модели, что прошлая работа прервана и что с ней делать
    // (interrupted-turn.ts). Проверяем по ЖИВОМУ ПРОЦЕССУ релея этой самой
    // сессии (relayRunning, ключ relaySid) — НЕ по activeTurns (учёт кабинета
    // по паре пользователь+ассистент, GET /chat/active-turn): activeTurns
    // остаётся занятым всё время копирования файлов и персиста ПОСЛЕ того,
    // как релей уже прислал `done` и его процесс закончился — иначе человек
    // получал бы «тот ход прерван» про ход, который на самом деле уже
    // доставлен (до ~60 с на копию). Изолированная сессия пинга и обычный ход
    // одной пары, как и ходы до и после точки «Чистого листа», — РАЗНЫЕ
    // relaySid (freshSessionId и точка входят в ключ), поэтому отдельная
    // проверка !fresh не нужна — эту роль уже играет сравнение по relaySid;
    // старая проверка по activeTurns + !fresh путала оба случая (находки
    // ревью Б2 Step 6: копия файлов, чистый лист, разные языковые сессии).
    // Если прошлый ход этой сессии не прерван, а ждёт релей за шлагбаумом
    // выката, — вместо «тот ход прерван» заметка о недошедшем
    // (relayUndeliveredNote), и его текст этот ход несёт с собой (relayCarry).
    const pending = probe ? '' : this.relayPendingNote(relaySid);
    if (pending) contextPrefix += `${pending}\n\n`;
    const relayCarry = probe ? null : this.relayCarryFor(relaySid, { message, files: [] });

    // Требование языка — ПОСЛЕ всех дописанных блоков, перед самой репликой.
    //
    // Директива есть и в stablePrefix (то есть в системном промпте), но за ней
    // идут профиль, задачи, баланс и история — всё по-русски. Модель читает
    // язык последних строк как образец: Роман отвечал по-русски аккаунту с
    // language=en даже после того, как я починил это в прямом пути к Anthropic.
    // Здесь путь другой — через релей r.linkeon.io, — и правку пришлось повторить.
    // Форма ответа — рядом с концом промпта, по той же причине, что и язык.
    //
    // ЭТИ ДВА БЛОКА СОЗНАТЕЛЬНО ОСТАВЛЕНЫ ПЕР-ХОДОВЫМИ и не унесены в
    // stablePrefix вместе с персоной: перенос в системный промпт вернёт их в
    // НАЧАЛО контекста, то есть ровно туда, откуда их пришлось убирать. Весят
    // они при этом гроши — 1847 символов на 44 хода в замеренной сессии.
    // Память загрузок — ДО формы ответа и языковой строки, по той же причине,
    // что и гостевая приписка (см. chat.service.guest-carry.spec.ts): модель
    // читает язык и стиль последних строк как образец, а ссылки в блоке —
    // технические.
    if (uploadContext) contextPrefix += `${uploadContext}\n\n`;

    contextPrefix += `${MEETING_HONESTY_RULE}\n\n`;
    contextPrefix += `${RESPONSE_STYLE_RULE}\n\n`;

    contextPrefix +=
      `${LANGUAGE_REPLY_LINE[userLanguage] || LANGUAGE_REPLY_LINE[DEFAULT_LANGUAGE]}\n\n`;

    const prompt = contextPrefix + message;

    // Set streaming headers
    res.status(200);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Access-Control-Allow-Origin', '*');

    safeWrite({ type: 'begin' });

    const streamStartTime = Date.now();
    const chunks: string[] = []; // hoisted so catch block can access partial response
    // Текст МОДЕЛИ, ушедший человеку (delta/text/result), — без служебных
    // реплик релея (notice), ссылок на файлы и дописок бэка (маркеры,
    // карточки). По нему решается, было ли что списывать за оборванный ход, и
    // считается длина для запасного пути списания (partial-billing.ts).
    let modelText = '';
    // M4: хвост карточки продукта, который успел дописать обычный путь (см.
    // «Карточки продуктов, заведённые этим ходом» ниже), ДО того, как апстрим
    // упал уже после него. Без этой памятки catch-ветка чистит ОБЪЕДИНЁННЫЙ
    // текст от всех ```product-action``` блоков сразу — включая уже
    // прикреплённый серверный хвост, не только модельный мусор, — а повторный
    // takeForTurn() находит пустую выборку (attached_at уже выставлен
    // обычным путём) и новый хвост не допишет. Карточка пропадает из истории
    // молча. Хранит именно УЖЕ ДОПИСАННЫЙ текст хвоста, а не факт «дописан» —
    // catch-ветка дописывает его назад, а не вызывает productActionTail
    // второй раз.
    let attachedProductActionTail = '';

    // Файлы хода из done.outputFiles. Обработчик done синхронный, а файлы
    // сначала надо скопировать в наше хранилище (chat-files), поэтому ссылки
    // уходят после потока. Список общий для обоих прогонов, включая повтор
    // при пустом потоке.
    //
    // Хоist до try (а не внутри, как раньше): catch-путь (апстрим упал ПОСЛЕ
    // done, но до конца потока) тоже должен видеть эти файлы и дописать на
    // них ссылку — иначе ход со сбоем после done сохранялся бы в историю БЕЗ
    // ссылки на файл, который ассистент реально создал (а токены за ход всё
    // равно списались бы).
    const pendingFiles: RelayOutputFile[] = [];
    // Бюджет на копирование файлов за ВЕСЬ ход, а не по разу на каждый вызов
    // flushFileLinks (их может быть несколько — outputFiles и резолв пустых
    // скобок ниже): без общего дедлайна второй вызов получал бы свой полный
    // PERSIST_TURN_BUDGET_MS поверх уже потраченного первым.
    let filesDeadline: number | null = null;
    const budgetForFilesCall = (): number => {
      if (filesDeadline === null) filesDeadline = Date.now() + PERSIST_TURN_BUDGET_MS;
      return Math.max(0, filesDeadline - Date.now());
    };
    // Отправляет ссылку(и) на файлы хода клиенту и дописывает их в chunks —
    // РОВНО ОДИН раз на ход: вызывается и из обычного пути после потока, и
    // из catch (апстрим упал после done, но до конца чтения потока). Без
    // флага «once» оба пути подряд задвоили бы строку и скопировали файл
    // дважды.
    //
    // Дописываем ВСЕГДА, даже если модель уже вставила в текст свою ссылку на
    // релей — дубль ссылки в ответе лучше файла, который умрёт вместе с /tmp
    // релея (решение владельца).
    let filesFlushed = false;
    const flushFileLinks = async (): Promise<void> => {
      if (filesFlushed) return;
      filesFlushed = true;
      if (pendingFiles.length === 0) return;
      // Ссылки на файлы хода — уже на наше хранилище. Один и тот же текст
      // уходит и клиенту, и в историю: фронт сверяет ленту с историей
      // посимвольно (historyMerge.ts), и разные адреса в двух местах
      // задвоили бы ответ.
      const lines = await this.storeRelayLinks(
        outputFileLines(pendingFiles, AGENT_URL),
        AGENT_URL,
        { budgetMs: budgetForFilesCall(), userId },
      );
      const tail = '\n\n' + lines.join('\n');
      chunks.push(tail);
      safeWrite({ type: 'item', content: tail });
    };

    // total_cost_usd Claude CLI из события `done`. С CLI 2.1.280 у
    // возобновлённой сессии это сумма ВСЕЙ сессии, а не хода, — в списание не
    // идёт, только в лог и метаданные (см. computeSdkCharge). Объявлено здесь, а
    // не внутри callUpstreamOnce: self-heal может дёрнуть upstream дважды, и оба
    // прогона реально оплачены — считаем оба.
    let agentCostUsd = 0;
    // Стоимость самого хода по счёту CLI (см. computeSdkCharge). Суммируется по
    // обоим прогонам self-heal; хоть один без неё — неизвестна (RelayTurnCost).
    const agentTurnCost = new RelayTurnCost();
    // Сырой usage оттуда же. Суммируется по обоим прогонам self-heal, как и стоимость.
    const agentUsage: SdkUsageTotals = {
      input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0,
    };
    // Модель ответов: личный выбор или общий рубильник — релей сразу идёт к ней; проба — только Claude.
    const answerRoute = await resolveAnswerProvider(probe, userId, this.llmProvider);
    // Релей сообщил, что ход закончился БЕЗ финального ответа: упёрлись в потолок
    // шагов, ход прерван новым сообщением пользователя, отказ CLI или сбой связи.
    // С 17.11.2026 (решение владельца) такой ход списывается по фактическому
    // расходу, если человек успел что-то получить — текст модели или файл, — и
    // причина из PARTIAL_BILLED_REASONS (partial-billing.ts). Сбой, после
    // которого не пришло ничего, не тарифицируется. Для мониторинга ход в любом
    // случае неудачный: частота таких ходов уезжает в chat_quality (failed,
    // fail_reason, partial_billed) — несписанный расход мы оплачиваем в одиночку.
    let turnFailed = false;
    let failReason = '';
    // Чем ответил релей (done.provider/fallback) — в chat_quality.
    let turnProvider: LlmProvider | undefined;
    let turnFallback = false;
    // Для списания — липкий: self-heal суммирует usage обоих прогонов, и если
    // хоть один отвечала запасная модель, ход аварийный, даже когда повтор
    // ответил Claude (fallback-turn-cap.ts; ревью 22.12.2026).
    let turnFallbackAny = false;

    // Self-heal ниже может пропустить повтор, потому что за пустой прогон и
    // паузу сессию перехватил настоящий новый ход (relayRunning.get(relaySid)
    // !== relayMark) — тогда ЭТОТ ход завершается пустым не по вине модели:
    // ответ на самом деле уже готовит другой, более новый ход той же сессии.
    // persistResponse ниже из-за этого флага не подставляет заглушку «Ответ
    // не пришёл, попробуйте ещё раз» в историю: совет пробовать снова был бы
    // ложным, пробовать уже не нужно. В поток клиенту заглушка и без этого
    // флага не попадает — здесь, в обычном завершении, туда уходит fullText
    // (пустая строка), заглушка живёт только в этом aiText для истории.
    let selfHealSkippedForTakeover = false;
    // Заглушка в историю, когда повтор под шлагбаумом исчерпан. В fullText не
    // идёт — ход не тарифицируется и не учит профиль.
    let failureStub = '';
    // Последний отказ релея у хода, так и не дошедшего до него
    // (RelayDrainingError.lastRefusal): '503' — выкат, '502'/'ECONNREFUSED' —
    // авария. В chat_quality рядом с fail_reason relay_draining/relay_superseded.
    let relayRefusal: string | undefined;

    // Решение о списании и сумма — одно правило на ход (turnChargeFor,
    // partial-billing.ts): его читают и индикатор «N токенов» в `end`, и
    // persistResponse; разойдись они — человек увидел бы одно, а списалось бы
    // другое. Замыкание только собирает данные хода: зовётся по итогам потока,
    // когда turnFailed, текст модели и файлы хода уже известны. Текст для
    // решения — из chunks, а не fullText persistResponse: тот подменяет отказ
    // CLI заглушкой, а turnBilling узнаёт отказ именно по исходному тексту.
    // chargeText — текст для запасного пути обычного хода, свой у каждого места.
    //
    // Известное расхождение: поток упал уже ПОСЛЕ done и ушёл в главный catch —
    // клиент видит в `end` 0, а persistResponse спишет оборванный ход (partial).
    // Тот же класс, что у успешного хода, упавшего после done (там в `end` тоже
    // 0, а списание — за весь ход); в коде не чиним.
    //
    // fallbackCap — потолок аварийного хода (fallback-turn-cap.ts). Его ждут оба
    // места через fallbackCapFor(): запрос в базу один на ход и только если ход
    // отвечала запасная модель (done.fallback хоть одного прогона).
    const chargeFor = (chargeText: string, fallbackCap: number | null) => this.turnChargeFor(
      {
        text: this.stripLeakedToolSyntax(chunks.join('').trim()),
        chargeText,
        failed: turnFailed,
        failReason,
        modelText,
        files: pendingFiles.length,
      },
      agentUsage, agentCostUsd, agentTurnCost.usd, fallbackCap,
    );
    let fallbackCapP: Promise<number | null> | null = null;
    const fallbackCapFor = (): Promise<number | null> =>
      turnFallbackAny ? (fallbackCapP ??= this.fallbackTurnCap(userId)) : Promise.resolve(null);

    // Single persistence point — dedupe via `saved` flag so success and error paths
    // both call but only one actually writes.
    let saved = false;
    const persistResponse = async (final: boolean) => {
      if (saved) return;
      saved = true;
      // Снимаем in-flight метку → включаем короткий кулдаун на идентичный повтор,
      // затем чистим ключ, чтобы карта не росла.
      this.inflight.set(dkey, { state: 'done', ts: Date.now() });
      setTimeout(() => {
        const e = this.inflight.get(dkey);
        if (e && e.state === 'done' && Date.now() - e.ts >= this.DEDUP_COOLDOWN_MS) this.inflight.delete(dkey);
      }, this.DEDUP_COOLDOWN_MS + 2000);
      let fullText = this.stripLeakedToolSyntax(chunks.join('').trim());
      // Защита в глубину. Основной барьер — FATAL_RE на релее, но он ловит только
      // известные ему сигнатуры и только в своей сборке. Если служебный отказ CLI
      // всё же долетел сюда целым ответом, пользователь не должен увидеть его
      // дословно и тем более за него заплатить: в истории 70005550003 лежат
      // «You've hit your session limit · resets 11:50am (UTC)» и «Not logged in ·
      // Please run /login», выданные как реплики ассистента и стоившие токенов.
      //
      // cliRefusal — для метки журнала: отказ, узнанный по тексту, —
      // cli_fatal_text, какую бы причину ни прислал релей (turnBilling решает
      // так же). failReason для chat_quality остаётся релейным.
      let cliRefusal = false;
      if (this.looksCliFailure(fullText)) {
        this.logger.error(`CLI-отказ долетел до бэкенда как ответ (${userId}_${assistantId}): ${fullText.slice(0, 120)}`);
        turnFailed = true;
        failReason = failReason || 'cli_fatal_text';
        cliRefusal = true;
        fullText = chatFailureText('cliFatal', userLanguage, { storeBuild });
      }
      // Решение о списании и сумма — то же, что ушло в индикатор `end`
      // (chargeFor выше): отказ CLI решение узнаёт само, по исходному тексту из
      // chunks. Исключение — поток, упавший после done (см. у chargeFor): там в
      // `end` ушёл 0, а здесь оборванный ход спишется. Текст обычного хода для
      // запасного пути здесь — очищенный fullText, у индикатора — сырой
      // chunks.join(''): давнее различие, оставлено как есть. Считается здесь,
      // до chat_quality: partial_billed берёт ту же сумму, что уходит в
      // списание ниже.
      //
      // Решение владельца 17.11.2026: оборванный ход, после которого человек
      // что-то получил, списывается по фактическому расходу — billing[partial:…].
      // Сбой без ответа не выставляется (textCost 0). Расход перед Anthropic всё
      // равно понесён, поэтому пишем его в лог явно: иначе «бесплатные» ходы
      // станут невидимой статьёй затрат.
      const { billing, charge, tokens: textCost } = chargeFor(fullText, await fallbackCapFor());
      if (final) {
        // Quality-телеметрия: пустой ответ / англ-утечка / объём — для агрегатов
        // и алертов регрессии (инициатива «гарантия качества», беклог a867ef3b).
        // routed — выбор не Claude (личный или рубильник); «выбранный подвёл» — selected ≠ provider.
        const routed = answerRoute.provider !== 'claude';
        this.events?.track('chat_quality', {
          userId, sessionId: `${userId}_${assistantId}`,
          props: {
            assistant_id: assistantId,
            // Оборванный ход больше не проходит как ok. Раньше огрызок из одних
            // прогресс-меток («…Вношу группу А.», 209 символов) улетал сюда как
            // {ok:true} — по телеметрии всё было здорово, пока пользователь слал
            // «?» в тишину.
            ok: fullText.length > 0 && !turnFailed,
            empty: fullText.length === 0,
            chars: fullText.length,
            lang_mismatch: this.looksLanguageMismatch(fullText, userLanguage, message),
            failed: turnFailed,
            fail_reason: failReason || undefined,
            // Оборванный ход, списанный за пришедшее (partial-billing.ts): для
            // мониторинга он по-прежнему failed, а списание видно здесь. Флаг —
            // «действительно списано»: при нулевой сумме (одни файлы, а в done ни
            // usage, ни стоимости) строки списания нет — нет и флага.
            partial_billed: billing.partial && textCost > 0 ? true : undefined,
            relay_refusal: relayRefusal,
            provider: turnProvider,
            fallback: turnFallback || undefined,
            selected: routed ? answerRoute.provider : undefined,
            choice: routed ? answerRoute.choice : undefined,
          },
        });
      }
      if (final && fullText.length === 0) {
        this.logger.warn(
          `empty stream for session ${userId}_${assistantId} — r.linkeon.io completed without delta events ` +
          `(clientDisconnected=${clientDisconnected})`,
        );
      }
      // If we have actual content — save it.
      // If empty on final: don't pollute history with a stub AI row; save user message + a brief retry-hint.
      // (Frontend will reload history; user can simply resend.)
      // Заглушка шлагбаума в истории — всегда, даже за текстом хода (хвост
      // карточки продукта): иначе человек не узнал бы, что сообщение надо
      // отправить ещё раз.
      const aiText = failureStub
        ? [fullText, failureStub].filter(Boolean).join('\n\n')
        : fullText || (final && !selfHealSkippedForTakeover ? chatFailureText('noReply', userLanguage, { storeBuild }) : '');
      if (!aiText) return; // skip empty intermediate persists
      // ЭТО реальная точка списания (ниже addTokenTask). Логируем только здесь:
      // путь показа считает то же самое, дублировать в лог незачем. Сумма —
      // charge/textCost выше, до chat_quality.
      const logLine = !billing.billable
        ? `billing[skipped:${cliRefusal ? 'cli_fatal_text' : failReason}]: ход без финального ответа — не тарифицирован, ` +
          `иначе списали бы ${charge.tokens} (${charge.note})`
        : billing.partial
          ? `billing[partial:${billing.partial}:${charge.source}]: tokens=${textCost} ${charge.note}`
          : `billing[${charge.source}]: tokens=${textCost} ${charge.note}`;
      if (turnFailed || charge.source === 'length') this.logger.warn(logLine);
      else this.logger.log(logLine);

      // Алерт на аномально дорогой ход. Про ход юриста за $47 (169 208 токенов,
      // 23% его баланса за одно сообщение) мы узнали только потому, что полезли
      // смотреть логи руками — сам по себе такой ход ничем себя не обозначает.
      // fire-and-forget — алерт не должен влиять на списание.
      //
      // Сравниваем charge.tokens, а не textCost: у несписанного сбоя textCost=0,
      // и дорогой сбой иначе прошёл бы молча — а он-то как раз и интересен.
      await this.alertExpensiveTurn(userId, assistantId, charge, textCost);

      // Приписка о пробе (чтение — выше, в streamUniversalAgent) списывается
      // ЗДЕСЬ, ДО записей в Postgres ниже (сохранение ответа, addTokenTask):
      // доставка приписки в сессию релея от нашей базы не зависит — релей её
      // уже получил и использовал, — а если упавшая база помешает дойти до
      // записи ниже, приписка осталась бы в Redis и уехала бы ещё раз со
      // следующим ходом. Условие успеха то же: !turnFailed && fullText.length > 0.
      // Фоном: ход не ждёт списания, сбой стирания не портит сохранённый ответ.
      if (guestCarryConsumed && fullText.length > 0 && !turnFailed) {
        const redis = this.redis;
        if (redis) {
          void dropGuestCarry(redis, userId, assistantId)
            .then(() => this.logger.log(`guest carry dropped (assistant ${assistantId})`))
            .catch((e: any) => {
              this.logger.warn(`guest-carry: стереть не удалось (${userId}_${assistantId}): ${e?.message}`);
            });
        }
      }
      try {
        const sessOverride = fresh ? freshSessionId : undefined;
        if (userMsgPersisted) {
          await this.saveAssistantMessageRow(userId, assistantId, aiText, textCost, sessOverride);
        } else {
          await this.saveChatHistory(userId, assistantId, message, aiText, textCost, sessOverride);
        }
        if (fullText.length > 0) {
          // Списание — за ход с ответом, в том числе оборванный, если человек
          // успел что-то получить (billing.billable, partial-billing.ts).
          // Обучение профиля и разбор задач идут в любом случае: оборванный ход
          // всё равно был настоящим разговором, и терять из него контекст незачем.
          //
          // Оборванный ход с нулевым расходом (одни файлы, а в done ни usage, ни
          // стоимости) строку не пишет: планировщик (TokenAccountingService)
          // поднял бы 0 до минимума в 1 токен, а индикатор и история показали 0.
          // Обычный ход — как раньше.
          if (billing.billable && (textCost > 0 || !billing.partial)) {
            const turnCostUsd = agentTurnCost.usd;
            await this.addTokenTask(userId, 0, textCost, agentId, {
              costUsd: Number(agentCostUsd.toFixed(4)),
              turnCostUsd: turnCostUsd === null ? null : Number(turnCostUsd.toFixed(4)),
              source: charge.source,
              taken: charge.taken,
              durationMs: Date.now() - streamStartTime,
              replyChars: fullText.length,
              ...(billing.partial ? { partial: billing.partial } : {}),
            });
            // Страховка сработала на ЗАПИСАННОМ списании — релей, похоже, ошибся.
            this.alertTurnCostFloor(userId, assistantId, charge, textCost);
            // Сторож роста стоимости: ход за ходом дороже — алерт. Только здесь,
            // за записанным списанием: пустой ответ, несписанный сбой и сбой
            // записи истории до списания не доходят — значит, и до сторожа.
            // Не ждём: ход от него не зависит.
            void this.costGrowth?.recordTurn(
              { kind: 'chat', userId, assistantId, assistantName: agentName },
              { tokens: textCost, usd: charge.usd, note: charge.note },
              { balance: () => this.getTokenBalance(userId) },
            );
          }
          // Ход, не дождавшийся релея (failureStub), разговором не был: в
          // fullText разве что хвост карточки — учить по нему нечему.
          const learn = !failureStub;
          // Профиль формируется всегда, и у пинга (fresh) тоже. Ход после точки
          // «Чистого листа» — обычный разговор: точка скрывает от ассистента
          // старый контекст, но не выключает обучение профиля и разбор задач.
          if (this.neo4j && learn) {
            try { await this.neo4j.consolidateFromChat(userId, assistantId, message, fullText); } catch {}
          }
          // Задачи из fresh-разговора (пинг) не извлекаем — без побочных задач.
          // turnAt — момент хода, а не этой записи после ответа: см. streamChat.
          if (this.tasksService && !fresh && learn) {
            try { await this.tasksService.extractFromTurn(userId, assistantId, message, fullText, turnAt); } catch {}
          }
          if (this.businessProfile && !fresh && learn) {
            try { await this.businessProfile.extractFromTurn(userId, assistantId, message, fullText); } catch {}
          }
        }
      } catch (e: any) {
        this.logger.warn(`persistResponse failed: ${e.message}`);
      }
    };

    // Метка хода — одна на оба вызова upstream (самолечение пустого потока
    // зовёт его второй раз) И на catch ниже: если апстрим рвётся ПОСЛЕ того,
    // как модель уже открыла карточку (инструмент продуктов отработал до
    // обрыва), её нельзя терять — catch забирает её тем же nonce, а не
    // заводит новый (под новым nonce карточка осталась бы висеть «ничьей» до
    // следующего хода). Вынесено ДО try, поэтому и объявлено здесь, а не
    // внутри.
    const productsTurn = randomUUID();

    // Метка этого хода (openTurn/closeTurn) — см. комментарий у openTurn: снять
    // отметку в finally можно только если она ещё своя, а не уже переписана
    // новым ходом по той же паре (находка «Затыков недели» 2ff1a026).
    let turnMark: number | null = null;

    try {
      // Ход пошёл в upstream — с этого места и до finally его нельзя рвать
      // рестартом. Инкремент внутри try, чтобы декремент в finally был парным
      // при любом исходе.
      this.activeStreams++;
      turnMark = this.openTurn(`${userId}_${assistantId}`, streamStartTime);
      // Пинг, пока клиенту долго ничего не уходит: держит соединение через
      // nginx (proxy_read_timeout) и клиентов с таймаутом ожидания строки —
      // Flutter, внешние сервисы; веб и Flutter незнакомый тип пропускают.
      // Внутри try — чтобы finally гасил его при любом исходе.
      clientPing = startClientPing(() => {
        if (!res.writableEnded) safeWrite({ type: 'ping' });
      });
      // Один вызов upstream r.linkeon: парсит SSE, пушит в chunks и стримит
      // 'item' клиенту. Вынесено в замыкание ради self-heal ретрая пустого потока.
      // Consent перечитывается перед КАЖДЫМ вызовом: за backoff он мог быть
      // отозван, а stablePrefix уже содержит заранее собранные блоки.
      const prepareUpstreamAttempt = async () => {
        const allowed = await automaticProfilingAllowed(this.pg, userId);
        return {
          sessionId: relaySessionForProfiling(baseRelaySid, allowed),
          systemPrompt: allowed
            ? stablePrefix
            : stripRelayProfilingBlocks(stablePrefix, profilingBlocks),
        };
      };
      // fs_key и activity должны соответствовать фактической сессии попытки,
      // включая смену режима на self-heal retry.
      let linkeonFields = linkeonRelayFields(userId, relaySid);
      const callUpstreamOnce = async (attempt: { sessionId: string; systemPrompt: string }, mark: number): Promise<void> => {
        const attemptLinkeonFields = linkeonRelayFields(userId, attempt.sessionId);
        linkeonFields = attemptLinkeonFields;
        // Agent-direct TalerID: when the user connected the TalerID ecosystem, hand
        // the file-agent a full-scope access token + the MCP base URL of the env we
        // point at (staging vs api.talerid.io). The file-agent injects a per-session
        // MCP config and allowlists ONLY notes/messages tools — NEVER calendar (that
        // stays on the backend-mediated card flow). Not connected → fields omitted →
        // agent runs exactly as today.
        const tid = await this.taleridAgentFields(userId);
        // Инструмент продуктов. Владелец едет ПОДПИСЬЮ в заголовке, а не
        // подсказкой в промпте: телефоном в аргументе правились бы чужие сайты.
        // Тот же токен открывает справку: язык, клиент и вид ассистента едут в
        // подписи; там же метка хода — по ней в конце хода забираются карточки.
        const pf = productsRelayFields(userId, {
          lang: userLanguage,
          client: clientKind(storeBuild, ui),
          agent: agentId.startsWith('custom:') ? 'custom' : 'staff',
          turn: productsTurn,
        });
        // Форма multipart — поток: второй раз её не отправить, поэтому на каждый
        // повтор под шлагбаумом — новая (relay-drain-retry.ts).
        const buildForm = () => {
          const FormData = require('form-data');
          const fd = new FormData();
          fd.append('message', prompt);
          // Стабильная часть — в --system-prompt релея, отправляется один раз на
          // сессию и кэшируется. История — отдельным полем: релей вставит её
          // только если стартует без --resume. Старый релей оба поля игнорирует
          // и продолжает работать, поэтому выкатывать надо СНАЧАЛА релей: в
          // обратном порядке персона исчезнет из промпта и ассистенты начнут
          // представляться Claude.
          if (attempt.systemPrompt) fd.append('systemPrompt', attempt.systemPrompt);
          if (historyBlock) fd.append('history', historyBlock);
          // relay (r.linkeon.io) держит СВОЮ память по sessionId и резюмит
          // Claude-сессию — прежний id протащил бы прошлый разговор мимо любых
          // наших фильтров. Поэтому чистую память после точки «Чистого листа»
          // даёт метка точки в ключе релея (relay-session.ts), а у пинга
          // мониторинга (fresh) — своя одноразовая сессия.
          // Язык — часть ключа сессии.
          //
          // Релей резюмит Claude-сессию по sessionId и тащит в неё весь прежний
          // разговор. У человека, сменившего язык, накопленная русская переписка
          // перевешивала любые указания в промпте: три правки подряд не помогли,
          // ассистент отвечал «Рад снова тебя видеть» по-русски аккаунту с
          // language=en. Другой язык — другая сессия, чистая память, никакого
          // русского образца перед глазами.
          //
          // Цена: при смене языка ассистент забывает прежний разговор. Это
          // честнее, чем отвечать не на том языке, а история в нашей БД
          // сохраняется и показывается пользователю как была.
          fd.append('sessionId', attempt.sessionId);

          // Модель хода. Пинги мониторинга просят haiku: «ответь одним словом ок»
          // не требует Opus, а обвязка Claude Code (системный промпт CLI +
          // определения MCP-тулов, ~47k токенов) грузится независимо от содержания
          // хода и на Opus стоит ~$0.20 против ~$0.02 на haiku.
          //
          // Боевые ходы с 23.09.2026 называют модель явно (common/chat-model.ts),
          // а не полагаются на 'default' релея. Поле по-прежнему необязательное и
          // деградирует безопасно в обе стороны: старый релей его игнорирует, а
          // релей с белым списком, где нашего значения ещё нет, подставит свой
          // 'default'. В обоих случаях ход проходит — просто пин не действует,
          // и узнать об этом можно только по modelUsage, не по ошибке.
          fd.append('model', probe ? PROBE_MODEL : CHAT_MODEL);
          for (const [k, v] of Object.entries(relayProviderFields(probe, answerRoute.provider))) fd.append(k, v);

          if (tid) {
            fd.append('talerid_token', tid.token);
            fd.append('talerid_mcp_url', tid.mcpUrl);
          }

          fd.append('products_token', pf.products_token);
          fd.append('products_mcp_url', pf.products_mcp_url);
          // Инструменты Linkeon (mcp__linkeon__*): пользователь — в подписи
          // токена, а не в аргументе, который пишет модель; папка хода — fs_key.
          appendLinkeonFields(fd, attemptLinkeonFields);
          return fd;
        };

        const agentRes = await this.postRelayTurn(attempt.sessionId, mark, relayCarry, () => {
          const fd = buildForm();
          return axios.post(`${AGENT_URL}/chat`, fd, {
            headers: { ...fd.getHeaders(), ...relayAuthHeaders() },
            responseType: 'stream',
            timeout: RELAY_TURN_BUDGET_MS,
            maxRedirects: 0,
          });
        });

        // Шаг работы (tool) между кусками текста: первый кусок после него
        // получает разделитель (block-separator.ts), иначе «файл.Готово».
        const joiner = new BlockJoiner(() => chunks.join(''));
        await new Promise<void>((resolve, reject) => {
          let buffer = '';
          agentRes.data.on('data', (chunk: Buffer) => {
            try {
              buffer += chunk.toString();
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                try {
                  const ev = JSON.parse(line.slice(6));

                  if (ev.type === 'delta' || ev.type === 'text') {
                    const text = joiner.text(ev.text);
                    chunks.push(text);
                    // Текст модели — отдельно от служебных реплик (partial-billing.ts).
                    if (typeof text === 'string') modelText += text;
                    safeWrite({ type: 'item', content: text });
                  } else if (ev.type === 'notice' && ev.text) {
                    // Служебная реплика платформы («ответ прерван», «упёрлись в
                    // лимит шагов»). В отличие от `result` — дописывается ВСЕГДА.
                    //
                    // Раньше релей слал такие пояснения обычным `result`, и ветка
                    // ниже глушила их всякий раз, когда текст уже шёл, — то есть
                    // ровно в том случае, ради которого они и написаны. Поэтому
                    // оборванный ответ выглядел как молчание: пользователь читал
                    // «Вношу группу А.» и тишину, а потом слал «?».
                    const text = joiner.text(ev.text);
                    chunks.push(text);
                    safeWrite({ type: 'item', content: text });
                  } else if (ev.type === 'tool') {
                    joiner.tool();
                    // Шаг работы для клиента, который его рисует (activity-map.ts).
                    // В chunks не идёт: к тексту ответа отношения не имеет.
                    if (ui.activity) {
                      const step = toActivity(ev.tool, ev.input, { userId, relaySessionId: attempt.sessionId, fsKey: attemptLinkeonFields.fs_key });
                      if (step) safeWrite(step);
                    }
                  } else if (ev.type === 'result' && ev.text) {
                    if (chunks.length === 0) {
                      chunks.push(ev.text);
                      modelText += String(ev.text);
                      safeWrite({ type: 'item', content: ev.text });
                    }
                  } else if (ev.type === 'done') {
                    ({ provider: turnProvider, fallback: turnFallback } = readDoneProvider(ev));
                    if (turnFallback) turnFallbackAny = true;
                    if (ev.failed === true) {
                      turnFailed = true;
                      failReason = typeof ev.failReason === 'string' ? ev.failReason : 'unknown';
                    }
                    if (typeof ev.costUsd === 'number' && ev.costUsd > 0) {
                      agentCostUsd += ev.costUsd;
                    }
                    agentTurnCost.add(ev);
                    if (ev.usage && typeof ev.usage === 'object') {
                      for (const k of Object.keys(agentUsage) as (keyof SdkUsageTotals)[]) {
                        const v = ev.usage[k];
                        if (typeof v === 'number' && v > 0) agentUsage[k] += v;
                      }
                    }
                    // Файлы хода — не отсюда: их сначала надо скопировать к
                    // нам, а этот обработчик синхронный. Ссылки уходят после потока.
                    collectOutputFiles(pendingFiles, ev.outputFiles);
                  }
                } catch {}
              }
            } catch (e: any) {
              this.logger.warn(`data handler error (non-fatal): ${e.message}`);
            }
          });
          agentRes.data.on('end', () => resolve());
          agentRes.data.on('error', (err: Error) => reject(err));
        });
      };

      // Метка «процесс релея этой сессии идёт» (relayRunning, ключ relaySid) —
      // отдельный учёт от activeTurns: ровно тот промежуток, пока на релее
      // реально может существовать убиваемый процесс. Открыта вокруг ОБОИХ
      // возможных вызовов callUpstreamOnce (включая self-heal), закрыта в
      // finally ДО копирования файлов (flushFileLinks ниже) — та часть хода
      // уже не прерываема сообщением на релее, процесс там не живёт.
      let relayMark = this.beginRelayRun(relaySid);
      const runUpstreamAttempt = async (takeoverSensitive = false): Promise<void> => {
        const attempt = await prepareUpstreamAttempt();
        // Повторная проверка ПОСЛЕ consent-query: за неё тоже мог прийти новый
        // ход. Метку переносим на фактический ключ попытки, чтобы finally не
        // закрыл чужой процесс и takeover-семантика сохранилась при смене режима.
        if (takeoverSensitive && this.relayRunning.get(relaySid) !== relayMark) {
          this.logger.warn(`self-heal retry skipped for ${relaySid} — a newer turn took over the session`);
          selfHealSkippedForTakeover = true;
          return;
        }
        if (attempt.sessionId !== relaySid) {
          this.endRelayRun(relaySid, relayMark);
          relaySid = attempt.sessionId;
          relayMark = this.beginRelayRun(relaySid);
        }
        await callUpstreamOnce(attempt, relayMark);
      };
      try {
        await runUpstreamAttempt();

        // SELF-HEAL: r.linkeon иногда отдаёт ПУСТОЙ поток (0 delta-событий, ~сотни
        // мс) — корень жалоб «постоянно выдаёт ошибку». Если ничего не пришло и
        // клиент ещё на связи — тихо повторяем upstream ОДИН раз, прежде чем отдать
        // юзеру пустоту. Безопасно: при пустом chunks клиенту ещё не ушло ни одного
        // 'item' (дублей не будет). Инцидент/находка 2026-07-12.
        //
        // Шаги работы (activity) под эту гарантию не подпадают: неудавшийся
        // прогон мог успеть прислать свои шаги ДО того, как понял, что поток
        // пуст, а повтор пришлёт свои — итог видимый, но не ломающий: веб
        // покажет повтор счётчиком («×2») или второй строкой, ответ не страдает.
        // Ход из одних файлов — не пустой: раньше их ссылки уже лежали в chunks к
        // этому месту, и повтора не было. Без этой проверки релей гонялся бы
        // второй раз — двойная оплата и дубли файлов.
        if (chunks.length === 0 && pendingFiles.length === 0 && !clientDisconnected) {
          this.logger.warn(`empty stream from r.linkeon for ${userId}_${assistantId} — self-heal retry`);
          this.events?.track('chat_quality', {
            userId, sessionId: `${userId}_${assistantId}`,
            props: { assistant_id: assistantId, self_heal_retry: true },
          });
          await new Promise((r) => setTimeout(r, 800));
          // Проверка takeover — внутри runUpstreamAttempt после свежего
          // consent-query: новый ход мог перехватить сессию и за эту паузу, и за
          // сам запрос настроек. При смене режима метка переедет на новый ключ.
          try {
            await runUpstreamAttempt(true);
          } catch (e: any) {
            // Шлагбаум выката — не «повтор не удался»: исход решает главный catch.
            if (e instanceof RelayDrainingError) throw e;
            this.logger.warn(`self-heal retry failed: ${e.message}`);
          }
        }
      } finally {
        this.endRelayRun(relaySid, relayMark);
      }

      // Ссылки на файлы хода из done.outputFiles — см. flushFileLinks выше.
      // Условие «в ответе ещё нет адреса релея» СНЯТО (решение владельца):
      // если модель сама напечатала ссылку на релей, файл всё равно нужно
      // скопировать и дописать свою ссылку — дубль лучше мёртвого /tmp.
      await flushFileLinks();

      // Ссылки на файлы, которые ассистент оформить не смог — см.
      // resolveEmptyFileLinks. Две формы: пустые скобки `[Скачать x.pdf]()`
      // и готовый адрес, набранный текстом (обычно в блоке кода, где
      // разметка не работает и кликнуть нельзя).
      try {
        const full = chunks.join('');
        const hasEmpty = /\[[^\]]+\]\(\s*\)/.test(full);
        const hasBareUrl = full.includes(`${AGENT_URL}/files/`);
        if ((hasEmpty || hasBareUrl) && !clientDisconnected) {
          // null — запрос упал (ошибка, не честное «пусто»); на нём запасной
          // запрос не делаем (ревью 26.10.2026): тот же релей тем же секретом
          // откажет и там, а повтор только тратит время самого хода.
          const listSession = (sid: string): Promise<any[] | null> =>
            axios
              .get(`${AGENT_URL}/session/${encodeURIComponent(sid)}/files`, {
                timeout: 10_000,
                headers: relayAuthHeaders(),
                maxRedirects: 0,
              })
              .then((r) => (Array.isArray(r.data) ? r.data : []))
              .catch((e) => {
                if (e?.response?.status === 401) this.logger.warn('релей отклонил секрет (401)');
                return null;
              });
          // Список нужен только чтобы сопоставить ИМЯ из пустых скобок с
          // адресом. Готовый адрес самодостаточен — ради него relay не дёргаем.
          // Папка хода — fs_key (linkeon-relay-fields.ts); пусто или нет fs_key
          // (нет секретов для него — см. linkeon-relay-fields.ts) — папка по
          // ключу сессии хода: релей ещё без fs_key или файл из хода до
          // выката. До 26.10.2026 здесь стоял ключ без языка
          // (`<userId>_<assistantId>`), и обычный ход смотрел не в свою папку.
          // Второй запрос — только когда первый честно ответил «пусто», а не
          // когда упал.
          let listed: any[] = [];
          if (hasEmpty) {
            const byFsKey = linkeonFields.fs_key ? await listSession(linkeonFields.fs_key) : [];
            if (byFsKey === null) {
              listed = [];
            } else if (byFsKey.length > 0) {
              listed = byFsKey;
            } else {
              listed = (await listSession(relaySid)) ?? [];
            }
          }

          let resolved = resolveEmptyFileLinks(full, listed, AGENT_URL);

          // Файл уже ушёл выше через flushFileLinks (done.outputFiles) — та
          // же пустая строка `[Скачать x.pdf]()` часто ссылается на ТОТ ЖЕ
          // файл, resolveEmptyFileLinks нашёл бы для него второй адрес, и
          // ниже он скопировался бы в MinIO второй раз отдельным объектом, а
          // в ответе получилась бы задвоенная строка на один и тот же файл.
          if (resolved.length > 0 && pendingFiles.length > 0) {
            // Через outputFileLines, а не свой разбор адреса: та же функция
            // уже пишет итоговые строки для pendingFiles (flushFileLinks
            // выше), и префикс (relayFilesPrefix) у них гарантированно один
            // и тот же. Сравниваем по хвосту строки `](<адрес>)`, не парсим
            // адрес регуляркой — она ломается на «)» внутри имени файла
            // («Отчёт(1).pdf»): адрес незаконно считался бы обрезком, файл
            // уходил бы в MinIO второй раз отдельным объектом.
            const pendingUrls = outputFileLines(pendingFiles, AGENT_URL).map(
              (l) => l.slice(l.indexOf('](') + 2, -1),
            );
            resolved = resolved.filter(
              (line) => !pendingUrls.some((u) => line.endsWith(`](${u})`)),
            );
          }

          if (resolved.length > 0) {
            const tail = '\n\n' + (await this.storeRelayLinks(
              resolved, AGENT_URL, { budgetMs: budgetForFilesCall(), userId },
            )).join('\n');
            chunks.push(tail);
            safeWrite({ type: 'item', content: tail });
            this.logger.log(`filled ${resolved.length} file link(s) for ${relaySid}`);
          }
        }
      } catch (e: any) {
        // Подстановка — украшение: не смогли, ответ всё равно уходит целиком.
        this.logger.warn(`empty-link fill failed (non-fatal): ${e.message}`);
      }

      // Strip any [VIDEO_JOB:<uuid>] markers Roman may have hallucinated.
      // We re-inject only verified jobs from DB query below.
      for (let i = 0; i < chunks.length; i++) {
        chunks[i] = chunks[i].replace(/\s*\[VIDEO_JOB:[0-9a-f-]{36}\]\s*/gi, '');
        chunks[i] = chunks[i].replace(/\s*\[CALENDAR_PROPOSAL:[0-9a-f-]{36}\]\s*/gi, '');
        chunks[i] = chunks[i].replace(/\s*\{\{audio:id=[0-9a-f-]{36}\}\}\s*/gi, '');
      }

      // Detect video jobs created during this stream by querying recent jobs.
      // Roman's MCP-bridge tool calls don't surface structural tool_result events,
      // so we tag the stream with [VIDEO_JOB:<uuid>] markers for the frontend to
      // attach inline players. Border = streamStartTime, scoped to this user.
      try {
        const startTimeIso = new Date(streamStartTime).toISOString();
        const jobsRes = await this.pg.query(
          `SELECT id FROM video_jobs
           WHERE user_id = $1 AND created_at >= $2::timestamptz
           ORDER BY created_at ASC`,
          [userId, startTimeIso],
        );
        if (jobsRes.rows.length > 0) {
          const markers = jobsRes.rows.map((r: any) => `[VIDEO_JOB:${r.id}]`).join('\n');
          const tail = '\n\n' + markers;
          chunks.push(tail);
          safeWrite({ type: 'item', content: tail });
        }
      } catch (e: any) {
        this.logger.warn(`video marker injection failed: ${e.message}`);
      }

      // Detect calendar proposals created during this stream, same mechanism as
      // video jobs above: the MCP-bridge (agent) path used by real agents doesn't
      // emit structural tool_result events, so propose_calendar_event persists to
      // calendar_proposals and we tag the stream with [CALENDAR_PROPOSAL:<uuid>]
      // markers for the frontend to render the T6 card. Border = streamStartTime,
      // scoped to this user.
      try {
        const startTimeIso = new Date(streamStartTime).toISOString();
        const propRes = await this.pg.query(
          `SELECT id FROM calendar_proposals WHERE user_id = $1 AND created_at >= $2::timestamptz ORDER BY created_at ASC`,
          [userId, startTimeIso],
        );
        if (propRes.rows.length > 0) {
          const markers = propRes.rows.map((r: any) => `[CALENDAR_PROPOSAL:${r.id}]`).join('\n');
          const tail = '\n\n' + markers;
          chunks.push(tail);
          safeWrite({ type: 'item', content: tail });
        }
      } catch (e: any) {
        this.logger.warn(`calendar marker injection failed: ${e.message}`);
      }

      // Detect speech clips synthesized during this stream — same mechanism as
      // video jobs and calendar proposals above. generate_speech идёт через тот
      // же MCP-bridge и структурных tool_result не даёт, поэтому без этой
      // дописки плеер у пользователя не появлялся вообще: инструмент отработал,
      // токены списаны, клип в БД — и всё. Маркер `{{audio:id=<uuid>}}` фронт
      // уже умеет разбирать (customMarkdown.tsx, AUDIO_CLIP_REGEX).
      //
      // Пуш в `chunks` обязателен, а не только safeWrite: из chunks собирается
      // fullText, который персистится в историю — иначе плеер исчезал бы после
      // перезагрузки страницы. Border = streamStartTime, scoped to this user.
      //
      // Условие шире, чем у видео/календаря: `created_at ИЛИ last_used_at`.
      // Повтор того же текста — заявленная фича («бесплатно из кэша»), клип при
      // этом не создаётся заново, у него старый created_at, и по одному
      // created_at маркер бы не подставился: инструмент вернул бы ok, модель
      // сказала бы «готово», а плеера бы не было. SpeechService на кэш-хите
      // двигает last_used_at — по нему такой клип и попадает в выборку.
      //
      // LIMIT 50 — предохранитель: при потолке 20 синтезов в минуту длинный
      // стрим теоретически даёт сотни клипов, и все их маркеры уехали бы в один
      // ответ. Сортировка ASC, поэтому обрезаются самые старые.
      try {
        const startTimeIso = new Date(streamStartTime).toISOString();
        const clipsRes = await this.pg.query(
          `SELECT id FROM speech_clips
           WHERE user_id = $1 AND (created_at >= $2::timestamptz OR last_used_at >= $2::timestamptz)
           ORDER BY created_at ASC
           LIMIT 50`,
          [userId, startTimeIso],
        );
        if (clipsRes.rows.length > 0) {
          const markers = clipsRes.rows.map((r: any) => `{{audio:id=${r.id}}}`).join('\n');
          const tail = '\n\n' + markers;
          chunks.push(tail);
          safeWrite({ type: 'item', content: tail });
        }
      } catch (e: any) {
        this.logger.warn(`speech marker injection failed: ${e.message}`);
      }

      // Модели нельзя доверять печатать блок product-action самой: она видит
      // старые блоки в истории и знает actionId из результата инструмента —
      // могла бы скопировать чужой/просроченный блок или повторить свежий
      // второй раз. Чистим ОБЪЕДИНЁННЫЙ текст, а не каждый chunk по отдельности
      // (как [VIDEO_JOB:...] выше): поток режет ответ на чанки произвольно, и
      // блок на границе двух чанков построчная чистка просто не увидит.
      // Правим сам chunks (а не локальную переменную) — из него ниже собирают
      // и fullText для end.content, и persistResponse отдельно пересобирает
      // тот же chunks.join('') для истории; поправить только одну копию
      // значило бы разойтись между потоком и тем, что ляжет в БД.
      {
        const joined = chunks.join('');
        const cleaned = stripProductActionBlocks(joined);
        if (cleaned !== joined) chunks.splice(0, chunks.length, cleaned);
      }

      // Карточки продуктов, заведённые этим ходом: блок для клиента с
      // карточками, ссылка на кабинет — для остальных.
      try {
        const taken = (await this.productActions?.takeForTurn(userId, productsTurn, new Date(streamStartTime), 'web')) ?? [];
        const tail = productActionTail(taken, ui.cards, userLanguage);
        if (tail) {
          chunks.push(tail);
          safeWrite({ type: 'item', content: tail });
          // M4: запоминаем ровно то, что дописали, — если апстрим упадёт
          // ПОСЛЕ этой точки (но до конца функции), catch-ветка не должна
          // ни звать takeForTurn второй раз (вернёт [] — карточка уже
          // забрана), ни стирать этот хвост общей чисткой product-action
          // блоков.
          attachedProductActionTail = tail;
        }
      } catch (e: any) {
        this.logger.warn(`product action attach failed: ${e.message}`);
      }

      const fullText = chunks.join('');
      // Text cost. Основной путь — от РЕАЛЬНОЙ стоимости хода: file-agent
      // присылает costUsd в событии `done`, мы переводим его в Linkeon-токены
      // по курсу TOKENS_PER_USD. Старая формула (длина ответа × множитель)
      // осталась запасной: она игнорировала input и кэш, то есть ~90% расхода,
      // и потому не зависела от того, сколько работы реально выполнено.
      // Fallback нужен, если релей ещё старой сборки и costUsd не шлёт —
      // иначе ход стал бы бесплатным.
      // Картинки/видео списываются MCP-сервисами отдельно (см. toolSpent ниже).
      // Число для индикатора «X токенов». Считается тем же правилом (chargeFor →
      // turnChargeFor), что и реальное списание в persistResponse, — иначе юзер
      // увидит одно, а спишется другое. Сбой, за который не списали, — 0;
      // оборванный ход — по видимому тексту модели.
      // Текст обычного хода здесь — сырой chunks.join(''), в persistResponse —
      // очищенный fullText: давнее различие, оставлено как есть.
      const tokensUsed = chargeFor(fullText, await fallbackCapFor()).tokens;

      // Sum up tool-charged tokens (image, video, etc.) during this stream.
      // MCP-tools (MiscService.generateImage, VideoService.createJob,
      // SpeechService.synthesize) deduct directly from ai_profiles_consolidated
      // and write rows into generated_images / video_jobs / speech_clips with
      // tokens_spent. Aggregate from there.
      //
      // У speech_clips граница НАМЕРЕННО по created_at, без last_used_at —
      // в отличие от выборки маркеров выше. Кэш-хит выдаёт старый клип
      // бесплатно (tokensSpent: 0) и лишь двигает last_used_at; включи его
      // сюда — и в индикаторе «X токенов» всплыла бы плата за давний синтез,
      // которую сейчас не брали. Свежая вставка проходит по created_at и
      // несёт ровно ту сумму, что реально списана.
      let toolSpent = 0;
      const startIso = new Date(streamStartTime).toISOString();
      try {
        const r = await this.pg.query(
          `SELECT
             COALESCE((SELECT SUM(tokens_spent) FROM generated_images WHERE user_id = $1 AND created_at >= $2::timestamptz), 0)::bigint
             +
             -- Упавшее видео уже возвращено (failAndRefund: 'failed' и 'refund'
             -- одной транзакцией) — в число под ответом его не включаем.
             COALESCE((SELECT SUM(tokens_spent) FROM video_jobs WHERE user_id = $1 AND created_at >= $2::timestamptz AND status <> 'failed'), 0)::bigint
             AS spent`,
          [userId, startIso],
        );
        toolSpent = Number(r.rows[0]?.spent ?? 0);
      } catch (e: any) {
        this.logger.warn(`tool spend query failed: ${e.message}`);
      }
      // Озвучка — отдельным запросом, а не четвёртым слагаемым в том же SELECT:
      // speech_clips новее остальных таблиц, и на сервере, где миграция ещё не
      // докатилась, отсутствие relation уронило бы весь запрос разом — вместе с
      // уже работающим учётом картинок и видео (ровно так же, как падает
      // выборка маркеров выше, см. её catch). Своим try/catch озвучка теряет
      // только себя.
      try {
        const s = await this.pg.query(
          `SELECT COALESCE(SUM(tokens_spent), 0)::bigint AS spent
             FROM speech_clips WHERE user_id = $1 AND created_at >= $2::timestamptz`,
          [userId, startIso],
        );
        toolSpent += Number(s.rows[0]?.spent ?? 0);
      } catch (e: any) {
        this.logger.warn(`speech spend query failed: ${e.message}`);
      }

      const displayedTotal = tokensUsed + toolSpent;

      safeWrite({
        type: 'end',
        content: fullText,
        usage: { input: 0, output: displayedTotal, total: displayedTotal },
      });
      if (!clientDisconnected) {
        try { res.end(); } catch {}
      }

      // Async persist — dedup via `saved` flag with the catch-path persist.
      setImmediate(() => { void persistResponse(true); });
    } catch (err) {
      if (err instanceof RelayDrainingError) {
        // Шлагбаум выката — штатный исход, не сбой; 502/ECONNREFUSED до конца
        // бюджета — авария релея, error (logRelayDrainOutcome).
        logRelayDrainOutcome(this.logger, err);
        relayRefusal = err.lastRefusal === undefined ? undefined : String(err.lastRefusal);
      } else {
        this.logger.error(`Universal agent proxy error: ${err.message}`);
      }
      // Апстрим мог упасть ПОСЛЕ done (ev.outputFiles уже разобран синхронно
      // обработчиком `data`, ошибка пришла дальше по тому же потоку) — файлы
      // хода всё равно надо скопировать и дописать ссылкой, иначе их потерял
      // бы именно тот случай, ради которого pendingFiles вынесены перед try.
      try { await flushFileLinks(); } catch (e: any) { this.logger.warn(`flushFileLinks in catch failed: ${e.message}`); }
      // Карточки продуктов — та же история, что с файлами выше: апстрим мог
      // упасть ПОСЛЕ того, как модель успела дёрнуть инструмент продуктов
      // (правка уже встала в product_actions), но до конца потока. Без этого
      // карточка осталась бы «ничьей»: тот же productsTurn её больше не
      // подхватит (следующий ход заведёт новый nonce), а старый поиск по
      // created_at её бы нашёл, но только если бы такой поиск тут был.
      // takeForTurn безопасно вызывать даже если обычная ветка уже успела
      // забрать карточки этим же productsTurn — UPDATE ... WHERE attached_at
      // IS NULL во второй раз просто не находит строк и вернёт [] (см.
      // ProductActionsService.takeForTurn), так что задвоения нет ни здесь
      // само по себе, ни на стыке с успешной веткой.
      //
      // M4: НО если обычная ветка успела дописать свой хвост ДО падения
      // (attachedProductActionTail не пуст), повторный takeForTurn вернул бы
      // [] — карточка уже забрана, — и безусловная чистка ```product-action```
      // блоков ниже стёрла бы именно этот, уже прикреплённый, хвост: он
      // синтаксически такой же блок, как и модельный мусор, который чистка
      // обязана снимать. Карточка пропадала бы из истории молча. Поэтому в
      // этом случае чистим только то, что ДО хвоста, не трогая сам хвост и
      // не вызывая takeForTurn/productActionTail второй раз, — а хвост в
      // поток уже уехал обычной веткой, повторный safeWrite тут не нужен.
      try {
        if (attachedProductActionTail) {
          const last = chunks[chunks.length - 1];
          if (last === attachedProductActionTail) chunks.pop();
          const cleaned = stripProductActionBlocks(chunks.join(''));
          chunks.splice(0, chunks.length, cleaned, attachedProductActionTail);
        } else {
          const joined = chunks.join('');
          const cleaned = stripProductActionBlocks(joined);
          if (cleaned !== joined) chunks.splice(0, chunks.length, cleaned);
          // Ход под шлагбаумом выката до релея не дошёл: свои карточки (если их
          // завёл первый прогон self-heal) найдутся по метке хода. Запасной
          // путь по времени с начала хода за минуты ожидания подобрал бы только
          // чужие — заведённые другим ходом того же человека, — поэтому since = сейчас.
          const since = err instanceof RelayDrainingError ? new Date() : new Date(streamStartTime);
          const taken = (await this.productActions?.takeForTurn(userId, productsTurn, since, 'web')) ?? [];
          const tail = productActionTail(taken, ui.cards, userLanguage);
          if (tail) {
            chunks.push(tail);
            safeWrite({ type: 'item', content: tail });
          }
        }
      } catch (e: any) {
        this.logger.warn(`product action attach failed in catch: ${e.message}`);
      }
      // Try to write error to response; safeWrite is a no-op if client gone.
      if (err instanceof RelayDrainingError && err.superseded) {
        // Ход ждал релей за шлагбаумом, и его перебило новое сообщение: оно
        // уже несёт текст этого хода (relayCarryFor). Тихий конец — без
        // заглушки и без строки ассистента в истории.
        // Своя метка, не 'preempted': ответ не потерян, а придёт со следующим
        // ходом, — алерт пустых ответов такие ходы не считает.
        turnFailed = true;
        failReason = 'relay_superseded';
        selfHealSkippedForTakeover = true;
        safeWrite({ type: 'end', content: '', reason: 'superseded', usage: { input: 0, output: 0, total: 0 } });
      } else if (err instanceof RelayDrainingError) {
        // Релей обновлялся дольше бюджета повтора. Токены не списаны: причина
        // relay_draining — вне PARTIAL_BILLED_REASONS (partial-billing.ts), а
        // заглушка не в fullText.
        turnFailed = true;
        failReason = 'relay_draining';
        failureStub = chatFailureText('relayUpdating', userLanguage, { storeBuild });
        // Перед заглушкой мог уйти хвост карточки своего хода (её завёл первый
        // прогон self-heal): без пустой строки заглушка прилипла бы к
        // закрывающему ``` блока. В end — тот же текст, что ляжет в историю
        // (persistResponse склеивает их так же).
        const before = this.stripLeakedToolSyntax(chunks.join('').trim());
        safeWrite({ type: 'item', content: before ? '\n\n' + failureStub : failureStub });
        safeWrite({
          type: 'end',
          content: [before, failureStub].filter(Boolean).join('\n\n'),
          reason: 'relay_draining',
          usage: { input: 0, output: 0, total: 0 },
        });
      } else {
        const errText = chatFailureText('startFailed', userLanguage);
        safeWrite({ type: 'item', content: errText });
        safeWrite({ type: 'end', content: errText, usage: { input: 0, output: 0, total: 0 } });
      }
      if (!clientDisconnected) {
        try { res.end(); } catch {}
      }
      // Async persist — preserves user message + partial response.
      setImmediate(() => { void persistResponse(true); });
    } finally {
      this.activeStreams--;
      if (turnMark !== null) this.closeTurn(`${userId}_${assistantId}`, turnMark);
      clientPing?.stop();
    }
  }

  /**
   * Убирает утёкший в текст tool-call синтаксис — глитч деградации модели на
   * сверхдлинном контексте (инцидент 2026-07-10, сессия Романа): модель пишет
   * <invoke>/<parameter>-блоки и строки-артефакты «court» текстом вместо
   * реальных tool_use. Не трогает markdown-картинки ![](url) — так юзеру
   * показываются MCP-изображения в universal-agent-пути.
   */
  private stripLeakedToolSyntax(text: string): string {
    if (!text) return text;
    return text
      .replace(/<invoke name="[^"]*">[\s\S]*?<\/invoke>/g, '')
      .replace(/<invoke name="[^"]*">[\s\S]*$/g, '')
      .replace(/<\/?(?:invoke|parameter|function_calls)\b[^>]*>/g, '')
      .replace(/(^|\n)court(?=\n|$)/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private stripToolTags(text: string): string {
    return text
      .replace(/<\/?function_calls>/g, '')
      .replace(/<\/?get_metaphor_card>/g, '')
      .replace(/<\/?get_profile>/g, '')
      .replace(/<\/?tool_call>/g, '')
      .replace(/<\/?tool_result>/g, '')
      .replace(/<\/?invoke\b[^>]*>/g, '')
      .replace(/<\/?parameter\b[^>]*>/g, '')
      .replace(/<\/?antml:[^>]*>/g, '')
      .replace(/\[?\s*\{\s*"tool_name"\s*:\s*"[^"]*"\s*,\s*"arguments"\s*:\s*\{[^}]*\}\s*\}\s*\]?/g, '')
      // Remove fake/empty/placeholder markdown images
      .replace(/!\[[^\]]*\]\(\{?image_url\}?\)/g, '')
      .replace(/!\[[^\]]*\]\(https?:\/\/images\.linkeon\.io[^)]*\)/g, '')
      .replace(/!\[\]\([^)]*\)/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private async getRandomMetaphorCard(userId: string): Promise<string | null> {
    // Ensure active session exists
    const sessionRes = await this.pg.query(
      `SELECT id, cards_shown FROM game_sessions WHERE user_id = $1 AND session_state = 'active' ORDER BY started_at DESC LIMIT 1`,
      [userId],
    );
    let cardsShown: number[] = [];
    if (sessionRes.rows.length === 0) {
      await this.pg.query(
        `INSERT INTO game_sessions (user_id, session_type, session_state, cards_shown, started_at, last_activity) VALUES ($1, 'metaphor', 'active', '[]'::jsonb, now(), now())`,
        [userId],
      );
    } else {
      cardsShown = (sessionRes.rows[0].cards_shown || []).map(Number);
    }

    // Pick random card not yet shown
    const cardRes = await this.pg.query(
      `SELECT id, image_url FROM metaphor_cards WHERE id != ALL($1::int[]) ORDER BY RANDOM() LIMIT 1`,
      [cardsShown],
    );
    if (!cardRes.rows.length) {
      // All cards shown — reset session
      await this.pg.query(
        `UPDATE game_sessions SET cards_shown = '[]'::jsonb, last_activity = now() WHERE user_id = $1 AND session_state = 'active'`,
        [userId],
      );
      const resetRes = await this.pg.query(`SELECT id, image_url FROM metaphor_cards ORDER BY RANDOM() LIMIT 1`);
      if (!resetRes.rows.length) return null;
      return resetRes.rows[0].image_url;
    }

    const card = cardRes.rows[0];
    // Update session
    await this.pg.query(
      `UPDATE game_sessions SET cards_shown = cards_shown || $1::jsonb, last_activity = now() WHERE user_id = $2 AND session_state = 'active'`,
      [JSON.stringify([card.id]), userId],
    );

    return card.image_url;
  }

  async saveChatHistoryPublic(userId: string, agentId: string, userMsg: string, assistantMsg: string, tokensUsed = 0) {
    return this.saveChatHistory(userId, agentId, userMsg, assistantMsg, tokensUsed);
  }

  /**
   * Публичная НЕ-стримовая генерация ответа ассистента — для проактивных
   * рутинных пушей (Слой 3, RoutinePushService). Собирает персона-префикс +
   * профиль пользователя + сообщение, прогоняет через r.linkeon.io и возвращает
   * готовый текст. Историю/токены НЕ пишет (это делает вызывающий). Пустой
   * ответ → пустая строка.
   */
  /**
   * Ответ ассистента вне основного потока чата. Возвращает только текст — для
   * вызывающих, которые токены не списывают (резюме звонка, синтетические
   * пробы, поездки, пуши). Поэтому и строки billing[…] в логе не печатает.
   */
  async generateAgentReply(
    userId: string, assistantId: string, message: string, sessionIdOverride?: string, opts: AgentReplyOpts = {},
  ): Promise<string> {
    const { text, failed } = await this.agentReply(userId, assistantId, message, sessionIdOverride, false, opts);
    return failed ? '' : text;
  }

  async generateAgentReplyOutcome(
    userId: string, assistantId: string, message: string, sessionIdOverride?: string, opts: AgentReplyOpts = {},
  ): Promise<AgentReplyOutcome> {
    const { text, failed, failReason } = await this.agentReply(userId, assistantId, message, sessionIdOverride, false, opts);
    return { text, failed, failReason };
  }

  /**
   * То же самое, но со стоимостью хода.
   *
   * Считается тем же computeSdkCharge, что и обычный ход чата, — иначе одна
   * и та же консультация стоила бы по-разному в зависимости от того, спросили
   * её текстом или голосом.
   *
   * Раньше этот метод разбирал в потоке только текст, а `costUsd` и `usage` из
   * события `done` выбрасывал. Из-за этого консультации специалистов во время
   * звонка не тарифицировались вовсе: голос был бесплатным каналом к платным
   * ассистентам. Замечено владельцем 26.08.2026, когда он попросил показывать
   * расход на экране.
   *
   * По умолчанию списание относится к голосовым консультациям (voice-call) и
   * печатается как billing[voice:…]; opts.billingContext меняет только метку.
   * Алерт страховки работает как в двух других путях.
   */
  async generateAgentReplyWithCharge(
    userId: string, assistantId: string, message: string, sessionIdOverride?: string, opts: AgentReplyOpts = {},
  ): Promise<ChargedAgentReply> {
    return this.agentReply(userId, assistantId, message, sessionIdOverride, true, opts);
  }

  /**
   * Ход релея для внешнего канала — Telegram-бот (спека
   * 2026-12-25-tg-bot-via-relay-design.md). Промпт целиком от вызывающего:
   * у бота свои ассистенты пользователя и свой промпт группы, а личка берёт
   * персону, ключ сессии и хвост из buildUploadHandoff — тот же разговор, что
   * и веб. Остальное — как у хода с вложениями (uploadAndChat): учёт идущих
   * ходов, шлагбаум выката, копия файлов хода в хранилище, стоимость хода по
   * computeSdkCharge от turnCostUsd (не done.costUsd — у возобновлённой сессии
   * это стоимость всей сессии, инцидент 14.10.2026).
   *
   * Списания здесь нет: у бота платит владелец через TgBillingService, и
   * токены считает вызывающий из `tokens`. Упавший ход (failed) — tokens 0,
   * файлы не копируются: у бота он не доставляется. Причины: шлагбаум выката
   * (relay_draining, relay_superseded), дедлайн хода (deadline,
   * CHANNEL_TURN_DEADLINE_MS), поток без done (no_done), done.failed (его
   * failReason), отказ CLI текстом (cli_fatal_text — текст не отдаётся).
   * Частичного списания, как у веба (partial-billing.ts), здесь нет.
   * Видео хода — videoJobIds по метке хода из токена инструментов
   * (videoJobsForTurn), и у упавшего хода тоже; при броске его ищет
   * вызывающий тем же методом.
   *
   * Сессия занята запросом к релею, а у общего разговора ещё и ходом кабинета
   * этой пары, — RelaySessionBusyError без вызова релея: иначе релей
   * пре-эмптил бы идущий ход (activeChildren). Сбой запроса или потока до
   * done — бросок Error с одним видом ошибки (без секрета релея и токенов
   * формы); сбой потока после done ход не портит. Метки хода снимаются всегда.
   */
  async runChannelTurn(p: ChannelTurnParams): Promise<ChannelTurnResult> {
    const startedAt = Date.now();
    const AGENT_URL = process.env.AGENT_URL || 'https://r.linkeon.io';
    // Метка хода для поиска видео — из того же подписанного токена, что уходит
    // релею, а не отдельным полем: метка, которой generate_video помечает
    // задание, и метка поиска не могут разойтись. Разбор — в начале хода:
    // токен живёт 30 минут, ход — до CHANNEL_TURN_DEADLINE_MS (40), и к концу
    // долгого хода токен уже просрочен. Неразборчивый токен — без метки: у
    // такого хода нет инструментов, а значит и видео.
    let turnId: string | null = null;
    try {
      turnId = verifyLinkeonToolToken(p.linkeon.linkeon_token).turn;
    } catch {
      turnId = null;
    }
    // Модель — личный выбор владельца или общий рубильник, как у веб-хода.
    // Выбрал вызывающий (p.provider) — не выбираем снова: иначе этот запрос
    // встал бы после его проверки согласия. Сами — до проверки занятости:
    // проверка и метки ниже — в одном tick, без await между ними. Иначе за
    // время запроса в сессию успел бы войти веб-ход, и метка этого хода
    // перезаписала бы его.
    const provider = p.provider ?? (await resolveAnswerProvider(false, p.userId, this.llmProvider)).provider;
    const FormData = require('form-data');
    // Форма multipart — поток: на каждый повтор под шлагбаумом — новая.
    const buildForm = () => {
      const fd = new FormData();
      for (const f of p.files ?? []) fd.append('files', f.buffer, { filename: f.name, contentType: f.contentType });
      fd.append('message', p.message);
      fd.append('sessionId', p.relaySid);
      // Без поля релей подставил бы свой «universal agent» вместо персоны.
      if (p.systemPrompt) fd.append('systemPrompt', p.systemPrompt);
      if (p.history) fd.append('history', p.history);
      if (p.products) {
        fd.append('products_token', p.products.products_token);
        fd.append('products_mcp_url', p.products.products_mcp_url);
      }
      appendLinkeonFields(fd, p.linkeon);
      if (p.talerid) {
        fd.append('talerid_token', p.talerid.token);
        fd.append('talerid_mcp_url', p.talerid.mcpUrl);
      }
      for (const [k, v] of Object.entries(relayProviderFields(false, provider))) fd.append(k, v);
      return fd;
    };

    const turnKey = p.conversationAssistantId ? `${p.userId}_${p.conversationAssistantId}` : null;
    // Ход кабинета открывает activeTurns сразу, а до релея (relayRunning)
    // доходит через несколько await — у общего разговора смотрим обе метки.
    // Между waitConversationIdle и этим местом у вызывающего свои await, и
    // веб-ход, вошедший туда, ловится здесь.
    if (this.relayRunning.has(p.relaySid) || (turnKey !== null && this.activeTurns.has(turnKey))) {
      throw new RelaySessionBusyError(p.relaySid);
    }
    const turnMark = turnKey ? this.openTurn(turnKey) : 0;
    const relayMark = this.beginRelayRun(p.relaySid);
    this.beginStream();
    // Дедлайн хода (CHANNEL_TURN_DEADLINE_MS) — один таймер на ожидание релея
    // и чтение потока. К сроку поток открыт — рвём его; ещё не открыт —
    // флаг, и ответ релея закрываем сразу, как придёт.
    let deadlineHit = false;
    let stream: any = null;
    const deadline = setTimeout(() => {
      deadlineHit = true;
      stream?.destroy(new Error('relay turn deadline'));
    }, CHANNEL_TURN_DEADLINE_MS);
    try {
      const collector = new RelayStreamCollector(p.onTool);
      let drainFailure: string | null = null;
      try {
        const resp: any = await this.postRelayTurn(p.relaySid, relayMark, null, () => {
          const fd = buildForm();
          return axios.post(`${AGENT_URL}/chat`, fd, {
            headers: { ...fd.getHeaders(), ...relayAuthHeaders() },
            responseType: 'stream',
            timeout: 600000,
            maxRedirects: 0,
          });
        });
        if (deadlineHit) {
          // Релей ответил уже после срока. destroy без ошибки шлёт только close.
          resp.data.destroy();
        } else {
          await new Promise<void>((resolve, reject) => {
            stream = resp.data;
            // Строки собирает декодер потока: chunk.toString() на каждый кусок
            // резал бы кириллицу на границе кусков, и в ответе Telegram — чистом
            // тексте — появлялось бы «�».
            stream.setEncoding('utf8');
            stream.on('data', (chunk: string) => collector.feed(chunk));
            stream.on('end', () => { collector.end(); resolve(); });
            // close без end — поток оборван без ошибки: дальше это ход без done.
            stream.on('close', () => resolve());
            stream.on('error', (err: Error) => {
              // Срок вышел или ход уже закончен (done пришёл) — исход, а не
              // сбой: законченный ход не теряем, как в uploadAndChat.
              if (deadlineHit || collector.gotDone) resolve();
              else reject(err);
            });
          });
        }
      } catch (e: any) {
        if (!(e instanceof RelayDrainingError)) {
          // Наружу — только вид ошибки: в AxiosError секрет релея (заголовок)
          // и поля формы с токенами, а текст ошибки уходит в журналы бота.
          const status = e?.response?.status;
          throw new Error(`relay channel turn failed: ${errKind(e)}${Number.isInteger(status) ? ` status=${status}` : ''}`);
        }
        // Шлагбаум выката — штатный исход: ход не состоялся, списывать нечего.
        logRelayDrainOutcome(this.logger, e);
        drainFailure = e.superseded ? 'relay_superseded' : 'relay_draining';
      } finally {
        // Процесс релея закончился — метку снимаем ДО копирования файлов
        // (см. комментарий у объявления relayRunning).
        this.endRelayRun(p.relaySid, relayMark);
      }

      const text = drainFailure ? '' : stripProductActionBlocks(this.stripToolTags(collector.text())).trim();
      // Исход хода — до копии файлов: упавший ход у бота не доставляется и не
      // списывается, и копировать его файлы (до ~60 с) незачем.
      let failReason: string | undefined;
      if (drainFailure) failReason = drainFailure;
      else if (!collector.gotDone) failReason = deadlineHit ? 'deadline' : 'no_done';
      else if (collector.failed) failReason = collector.failReason ?? 'unknown';
      // Служебный отказ CLI («hit your usage limit», «Not logged in»), долетевший
      // целым ответом, — не ответ модели: как в вебе (turnBilling →
      // cli_fatal_text) не списывается, а текст не уходит в чат — в группе его
      // увидели бы посторонние.
      else if (this.looksCliFailure(text)) failReason = 'cli_fatal_text';

      // Видео хода — до исхода хода: у упавшего хода (max_turns после
      // generate_video) ролик оплачен и рендерится, он должен прийти.
      // Метки [VIDEO_JOB:…] из текста не годятся: generate_video запрещает
      // модели их писать, а скопированную из общей с вебом истории метку бот
      // прислал бы старым роликом. Шлагбаум выката (relay_draining,
      // relay_superseded) — релей ход не запускал, искать нечего.
      // Известное ограничение, не регрессия: при deadline и no_done задание
      // может закоммититься уже после этого запроса — такой ролик не доставится.
      const videoJobIds = drainFailure ? [] : await this.videoJobsForTurn(p.userId, turnId);

      if (failReason !== undefined) {
        return {
          text: failReason === 'cli_fatal_text' ? '' : text,
          failed: true,
          failReason,
          tokens: 0,
          usd: 0,
          files: [],
          videoJobIds,
          durationMs: Date.now() - startedAt,
        };
      }

      let files: Array<{ name: string; url: string }> = [];
      if (collector.outputFiles.length > 0) {
        // Копия к нам: на релее файлы живут во временном /tmp. storeRelayLinks
        // не бросает и без хранилища возвращает строки как были — с адресом релея.
        const lines = outputFileLines(collector.outputFiles, AGENT_URL);
        const stored = await this.storeRelayLinks(lines, AGENT_URL, { userId: p.userId });
        // Файл — по индексу, а не обратным разбором строки: storeRelayLinks
        // отдаёт строки один к одному, а имя придумывает модель — `x](y.txt`
        // жадный разбор понял бы неверно, имя с переводом строки не разобрал
        // бы вовсе, и файл молча пропал бы.
        const relayBase = relayFilesPrefix(AGENT_URL).slice(0, -'/files/'.length);
        files = collector.outputFiles.map((f, i) => {
          const prefix = `[Скачать ${f.name}](`;
          const line = stored[i] ?? lines[i];
          // Строку сменила копия в хранилище — адрес из неё; иначе — адрес релея.
          const url = line !== lines[i] && line.startsWith(prefix) && line.endsWith(')')
            ? line.slice(prefix.length, -1)
            : `${relayBase}${f.url}`;
          return { name: f.name, url };
        });
      }

      const turnCost = new RelayTurnCost();
      for (const ev of collector.dones) turnCost.add(ev);
      const charge = capFallbackCharge(
        this.computeSdkCharge(collector.usage, collector.costUsd, text, turnCost.usd),
        collector.fallback ? await this.fallbackTurnCap(p.userId) : null,
      );
      const logLine = `billing[${p.billingContext}:${charge.source}]: tokens=${charge.tokens} ${charge.note}`;
      if (charge.source === 'length') this.logger.warn(logLine);
      else this.logger.log(logLine);
      this.alertTurnCostFloor(p.userId, p.alertAssistantId, charge, charge.tokens);
      return {
        text,
        failed: false,
        tokens: charge.tokens,
        usd: charge.usd,
        files,
        videoJobIds,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(deadline);
      this.endStream();
      if (turnKey) this.closeTurn(turnKey, turnMark);
    }
  }

  /**
   * Задания видео хода внешнего канала — по метке хода (video_jobs.chat_turn_id,
   * её пишет generate_video из токена инструментов), а не по владельцу и
   * времени, как веб (streamUniversalAgent): ходы разных групп одного
   * владельца, его веб-ход и форма видео пишут тот же user_id, и ролик ушёл бы
   * в чужой чат — в группу с посторонними.
   *
   * Публичный: runChannelTurn при обрыве потока до done бросает, а ролик,
   * заказанный до обрыва, уже оплачен и рендерится — вызывающий ищет его сам в
   * catch хода по той же метке. Без метки — [] без запроса. Никогда не бросает:
   * сбой запроса — [] и предупреждение (видео без доставки, как у веба).
   */
  async videoJobsForTurn(userId: string, turnId: string | null | undefined): Promise<string[]> {
    if (!turnId) return [];
    try {
      const jobs = await this.pg.query(
        `SELECT id FROM video_jobs WHERE user_id = $1 AND chat_turn_id = $2 ORDER BY created_at`,
        [userId, turnId],
      );
      return jobs.rows.map((r: any) => String(r.id));
    } catch (e: any) {
      this.logger.warn(`channel turn video jobs lookup failed: ${e?.message}`);
      return [];
    }
  }

  /**
   * Ждёт, пока в разговоре нет идущего хода: ни запроса к релею по этой сессии
   * (relayRunning), ни хода кабинета этой пары (activeTurns). Для лички
   * Telegram — общего с вебом разговора (спека 2026-12-25-tg-bot-via-relay,
   * 1а): иначе её ход пре-эмптил бы ответ, который сейчас пишется в вебе.
   * true — дождались, false — вышло время.
   *
   * Между «свободно» и меткой runChannelTurn у вызывающего есть await —
   * если туда успеет веб-ход, runChannelTurn честно бросит
   * RelaySessionBusyError: у него проверка и метки в одном tick.
   */
  async waitConversationIdle(
    relaySid: string,
    userId: string,
    assistantId: string,
    timeoutMs: number,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ): Promise<boolean> {
    const key = `${userId}_${assistantId}`;
    const deadline = Date.now() + timeoutMs;
    while (this.relayRunning.has(relaySid) || this.activeTurns.has(key)) {
      if (Date.now() >= deadline) return false;
      await sleep(2000);
    }
    return true;
  }

  async recordAgentVersionTestCharge(
    userId: string,
    assistantId: string,
    charge: {
      tokens: number;
      costUsd: number;
      turnCostUsd?: number | null;
      source?: ChargeFacts['source'];
      taken?: ChargeTaken;
      durationMs?: number;
    },
    replyChars: number,
  ): Promise<void> {
    if (charge.tokens <= 0) return;
    const facts: ChargeFacts = {
      costUsd: Number(charge.costUsd.toFixed(4)),
      source: charge.source || 'cost',
      durationMs: charge.durationMs ?? 0,
      replyChars,
    };
    if (charge.turnCostUsd !== undefined) {
      facts.turnCostUsd = charge.turnCostUsd === null ? null : Number(charge.turnCostUsd.toFixed(4));
    }
    if (charge.taken) facts.taken = charge.taken;
    await this.addTokenTask(userId, 0, charge.tokens, assistantId, facts);
  }

  private async agentReply(
    userId: string, assistantId: string, message: string, sessionIdOverride: string | undefined, billed: boolean,
    opts: AgentReplyOpts = {},
  ): Promise<ChargedAgentReply> {    const startedAt = Date.now();
    const isNumeric = /^\d+$/.test(assistantId);
    const agentRes = isNumeric
      ? await this.pg.query('SELECT * FROM agents WHERE id = $1 LIMIT 1', [parseInt(assistantId, 10)])
      : await this.pg.query('SELECT * FROM agents WHERE name = $1 LIMIT 1', [assistantId]);
    const agent = agentRes.rows[0];
    if (!agent) throw new Error(`generateAgentReply: agent not found: ${assistantId}`);
    const agentName = agent.display_name || agent.name;
    const userLanguage = opts.testMode === true
      ? LanguageService.normalize(opts.testLanguage)
      : await this.language.resolveUserLanguage(userId);
    const agentDescription = opts.descriptionOverride !== undefined
      ? opts.descriptionOverride
      : agent.description;

    let profileText = '';
    if (opts.includeUserContext !== false && this.neo4j) {
      try { profileText = await this.neo4j.getProfileDescription(userId); } catch {}
    }

    // Деление то же, что в основном пути чата: постоянное для сессии —
    // отдельным полем в --system-prompt релея, пер-ходовое остаётся в теле.
    // Этот путь обслуживает TG-бота, голосовые консультации и quality-пробы;
    // до 30.08.2026 он клеил персону и профиль в каждую реплику, и в сессиях
    // qprobe_* это было видно замером даже после починки основного пути.
    let stablePrefix =
      `СИСТЕМНАЯ ИНСТРУКЦИЯ (имеет приоритет над всеми остальными). ` +
      `Ты ассистент по имени **${agentName}**${agentDescription ? ` — ${agentDescription}` : ''} на платформе LINKEON.IO. ` +
      `Всегда представляйся именно как ${agentName}. Никогда не упоминай, что ты Claude или другая AI-система помимо ${agentName}. ` +
      LanguageService.buildDirective(userLanguage) + `\n`;
    const systemPrompt = opts.systemPromptOverride !== undefined
      ? opts.systemPromptOverride
      : agent.system_prompt;
    if (systemPrompt && systemPrompt.trim()) {
      stablePrefix += `--- Персона и инструкции ассистента ${agentName} ---\n${systemPrompt.trim()}\n\n`;
    }
    const profilingBlocks: RelayProfilingBlocks = {};
    const allowedProfileText = await this.profileTextForPrompt(userId, profileText);
    if (allowedProfileText) {
      const profileBlockStart = stablePrefix.length;
      stablePrefix += `User profile:\n${allowedProfileText}\n\n`;
      profilingBlocks.personal = relayProfilingInsertion(stablePrefix, profileBlockStart);
    }
    if (opts.includeUserContext !== false && this.businessProfile) {
      try {
        const biz = (await automaticProfilingAllowed(this.pg, userId))
          ? await this.businessProfile.renderForPrompt(userId, agent.category)
          : '';
        if (biz) {
          const businessBlockStart = stablePrefix.length;
          stablePrefix += biz + '\n\n';
          profilingBlocks.business = relayProfilingInsertion(stablePrefix, businessBlockStart);
        }
      } catch (e: any) {
        this.logger.warn(`business profile injection failed (agent reply): ${e?.message}`);
      }
    }
    if (
      !(opts.testMode === true && opts.includeUserContext === false)
      && !(await automaticProfilingAllowed(this.pg, userId))
    ) {
      stablePrefix = stripRelayProfilingBlocks(stablePrefix, profilingBlocks);
    }

    // Требование языка последней строкой — по той же причине, что в двух
    // других путях: директива в начале тонет под русской персоной и профилем.
    // Третье место, где приходится это дублировать; сборку промпта стоит
    // однажды свести в одно место, но не посреди ответа Apple.
    //
    // Пер-ходовая часть начинается здесь: всё, что выше, уехало в stablePrefix.
    let prefix = '';
    prefix += `${MEETING_HONESTY_RULE}\n\n`;
    prefix += `${RESPONSE_STYLE_RULE}\n\n`;
    prefix +=
      `${LANGUAGE_REPLY_LINE[userLanguage] || LANGUAGE_REPLY_LINE[DEFAULT_LANGUAGE]}\n\n`;

    const prompt = prefix + message;

    const AGENT_URL = process.env.AGENT_URL || 'https://r.linkeon.io';
    // Модель ответов: личный выбор этого человека или общий рубильник (spec
    // 2026-10-31-global-llm-switch, раздел 4) — рутины, «Путь», план действий,
    // поездки, итоги и документы звонков, проба качества. ЛИЧНЫЙ выбор, а не
    // только рубильник, — потому что рутины и «Путь» (без своей sessionIdOverride)
    // пишут в ТУ ЖЕ сессию релея, что и чат человека (relaySessionKey ниже —
    // та же формула, что в основном пути). Разные модели у чата и у этих
    // фоновых путей заставляли бы одну сессию скакать между провайдерами и
    // каждый раз оплачивать весь контекст заново, без кэша.
    const route = await resolveAnswerProvider(false, userId, this.llmProvider);

    // Рутины и «Путь» продолжают ту же сессию релея, что и чат — значит, и
    // точку «Чистого листа» уважают ту же. Изолированные пробы (override) — без
    // неё. Читаем ДО consent ниже: тот обязан остаться последним await перед
    // multipart.
    const resetAt = sessionIdOverride ? null : await this.contextResetAt(userId, assistantId);

    // Consent проверяется один раз перед отправкой — последним await перед
    // multipart: consent и ключ выбираются уже после resolveAnswerProvider,
    // чтобы отзыв во время маршрутизации не ушёл на релей. Пока ход ждёт релей
    // за шлагбаумом выката (до ~149 с), подготовленный префикс уходит
    // повторно как есть — так же, как в ходе человека.
    // Изолированная проба без контекста не читает profile_data по её контракту.
    const dispatchProfilingAllowed = opts.testMode === true && opts.includeUserContext === false
      ? true
      : await automaticProfilingAllowed(this.pg, userId);
    const dispatchStablePrefix = dispatchProfilingAllowed
      ? stablePrefix
      : stripRelayProfilingBlocks(stablePrefix, profilingBlocks);
    // sessionIdOverride — для синтетических проб: изолированная сессия, чтобы не
    // коллидить с реальной сессией юзера/другими пробами (r.linkeon отдаёт пустой
    // поток при конкурентном обращении к ЗАНЯТОЙ сессии — инцидент 2026-07-12).
    // Язык в ключе сессии — по той же причине, что в основном пути: релей
    // резюмит прежний разговор, и накопленный русский перевешивает промпт.
    const baseRelaySid = sessionIdOverride || relaySessionKey(userId, assistantId, userLanguage, undefined, resetAt);
    const relaySid = relaySessionForProfiling(baseRelaySid, dispatchProfilingAllowed);

    const outboundPrompt = opts.testMode === true ? neutralizeAtMentions(prompt) : prompt;
    const outboundStablePrefix = opts.testMode === true
      ? neutralizeAtMentions(dispatchStablePrefix)
      : dispatchStablePrefix;
    const FormData = require('form-data');
    // Форма multipart — поток: на каждый повтор под шлагбаумом — новая.
    const buildForm = () => {
      const fd = new FormData();
      fd.append('message', outboundPrompt);
      if (outboundStablePrefix) fd.append('systemPrompt', outboundStablePrefix);
      fd.append('sessionId', relaySid);
      for (const [k, v] of Object.entries(relayProviderFields(false, route.provider))) fd.append(k, v);
      if (opts.testMode === true) fd.append('testMode', 'true');
      // Инструменты Linkeon — только когда вызывающий явно сказал linkeonTools:
      // true (см. AgentReplyOpts); по умолчанию — нет.
      //
      // fs_key — не инструмент, а имя папки хода, и уходит всегда (спека
      // 2026-11-02-pii-out-of-prompts-design.md, п. 3): без него релей называет
      // папку по ключу сессии — у проверки версии ассистента это base64 с
      // номером админа, — и путь к ней попадает в реплику модели.
      if (opts.linkeonTools === true) appendLinkeonFields(fd, linkeonRelayFields(userId, relaySid));
      else {
        const fsKey = relayFsKey(relaySid);
        if (fsKey) fd.append('fs_key', fsKey);
      }
      return fd;
    };
    const chunks: string[] = [];
    const usage: SdkUsageTotals = {
      input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0, webFetch: 0,
    };
    let costUsd = 0;
    let turnFailed = false;
    let failReason: string | undefined;
    let gotDone = false;
    const turnCost = new RelayTurnCost();
    // Ход отвечала запасная модель (done.fallback) — к списанию потолок
    // аварийного хода (fallback-turn-cap.ts), как у веб-хода.
    let turnFallback = false;
    // Фоновый ответ БЕЗ своей сессии (рутины, «Путь») пишет в основную сессию
    // человека. До 05.11.2026 он шёл мимо учёта ходов и пре-эмптил живой ход.
    // Теперь: сессия занята — атомарный отказ RelaySessionBusyError (проверка
    // и метка в одном tick, без await между ними), routine-push откладывает
    // доставку. activeTurns сознательно НЕ трогаем: кабинет человека не должен
    // блокироваться фоновой работой — человек важнее, его ход при необходимости
    // пре-эмптит рутину (beginRelayRun перезапишет метку).
    // Учёт: relayRunning + activeStreams для всех вызовов, включая голосовые.
    const mainSession = !sessionIdOverride;
    if (mainSession && this.relayRunning.has(relaySid)) {
      this.logger.log(`agentReply: фоновый ответ отложен — сессия занята (assistant ${assistantId})`);
      throw new RelaySessionBusyError(relaySid);
    }
    const relayMark = this.beginRelayRun(relaySid);
    this.beginStream();
    try {
    // Фоновый ход ждёт релей за шлагбаумом выката, как и ход человека, но без
    // carry: его промпт человек не писал. Если человек написал, пока фоновый
    // ход ждал, — уступаем, как при занятой сессии (routine-push отложит).
    // Вызов под своим коротким таймаутом ждёт по своему расписанию
    // (opts.relayDrainDelaysMs).
    let resp: any;
    try {
      resp = await this.postRelayTurn(relaySid, relayMark, null, () => {
        const fd = buildForm();
        return axios.post(`${AGENT_URL}/chat`, fd, {
          headers: { ...fd.getHeaders(), ...relayAuthHeaders() },
          responseType: 'stream',
          timeout: 300000,
          maxRedirects: 0,
        });
      }, opts.relayDrainDelaysMs);
    } catch (e) {
      if (e instanceof RelayDrainingError && e.superseded) throw new RelaySessionBusyError(relaySid);
      throw e;
    }
    // Разделитель после шага работы — как у веб-хода (block-separator.ts).
    const joiner = new BlockJoiner(() => chunks.join(''));
    await new Promise<void>((resolve, reject) => {
      let buffer = '';
      resp.data.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const ev = JSON.parse(line.slice(6));
            if (ev.type === 'delta' || ev.type === 'text') chunks.push(joiner.text(ev.text));
            else if (ev.type === 'tool') joiner.tool();
            else if (ev.type === 'result' && ev.text && chunks.length === 0) chunks.push(ev.text);
            else if (ev.type === 'done') {
              gotDone = true;
              // Стоимость и расход — здесь же, где их берёт основной путь.
              if (ev.failed === true) {
                turnFailed = true;
                failReason = typeof ev.failReason === 'string' && ev.failReason.length > 0
                  ? ev.failReason
                  : 'unknown';
              }
              if (typeof ev.costUsd === 'number' && ev.costUsd > 0) costUsd += ev.costUsd;
              turnCost.add(ev);
              if (ev.usage && typeof ev.usage === 'object') {
                for (const k of Object.keys(usage) as (keyof SdkUsageTotals)[]) {
                  const v = ev.usage[k];
                  if (typeof v === 'number' && v > 0) usage[k] += v;
                }
              }
              // Видимость (ревью 1.11, spec 2026-10-31-global-llm-switch §4):
              // цепочка релея может тихо ответить не той моделью, что выбрал
              // route выше (недоступность выбранной). Только лог — НЕ событие
              // chat_quality: этот путь (рутины, план действий, поездки,
              // итоги/документы звонков, проба качества) не должен портить
              // метрики монитора качества своими вызовами. При route.provider
              // === 'claude' не проверяем: запросу не передан provider, и
              // релей по тому же соглашению может не прислать его в done —
              // readDoneProvider() тогда честно вернёт undefined, а не 'claude'.
              if (readDoneProvider(ev).fallback) turnFallback = true;
              if (route.provider !== 'claude') {
                const { provider: turnProvider } = readDoneProvider(ev);
                if (turnProvider && turnProvider !== route.provider) {
                  this.logger.warn(`agentReply: выбрана ${route.provider} (${route.choice}), ответил ${turnProvider}`);
                }
              }
            }
          } catch {}
        }
      });
      resp.data.on('end', () => resolve());
      resp.data.on('error', reject);
    });
    } finally {
      this.endStream();
      this.endRelayRun(relaySid, relayMark);
    }
    if (mainSession && !gotDone) {
      // EOF без done: релей оборвался или человек пре-эмптил фоновый ответ.
      // Обрезанный текст нельзя писать в историю как успешный. Просим повторить
      // позже — routine-push отложит доставку.
      throw new RelaySessionBusyError(relaySid);
    }
    const text = this.stripToolTags(chunks.join('')).trim();
    const charge = capFallbackCharge(
      this.computeSdkCharge(usage, costUsd, text, turnCost.usd),
      billed && turnFallback ? await this.fallbackTurnCap(userId) : null,
    );
    if (opts.testMode === true) {
      const failure = turnFailed
        ? 'relay reported failure'
        : !text
        ? 'empty reply'
        : this.looksCliFailure(text)
        ? 'CLI failure reply'
        : charge.tokens <= 0
        ? 'non-billable upstream reply'
        : '';
      if (failure) throw new Error(`Agent version test failed: ${failure}`);
    }
    if (billed) {
      const logLine = `billing[${opts.billingContext || 'voice'}:${charge.source}]: tokens=${charge.tokens} ${charge.note}`;
      if (charge.source === 'length') this.logger.warn(logLine);
      else this.logger.log(logLine);
      this.alertTurnCostFloor(userId, assistantId, charge, charge.tokens);
    }
    return { text, failed: turnFailed, failReason, tokens: charge.tokens, costUsd, charge, durationMs: Date.now() - startedAt };
  }

  /** Public wrapper для chat.controller — после upload-and-chat обогащаем профиль + tasks. */
  async consolidateAfterChatPublic(
    userId: string,
    agentId: string,
    userMessage: string,
    assistantResponse: string,
    // Момент хода — created_at задач, извлечённых из него (см. streamChat).
    // Не передан — TasksService возьмёт момент вставки, как до точки «Чистого листа».
    turnAt?: Date,
  ): Promise<void> {
    if (this.neo4j) {
      try { await this.neo4j.consolidateFromChat(userId, agentId, userMessage, assistantResponse); } catch (e: any) {
        this.logger.warn(`consolidateAfterChatPublic neo4j failed: ${e?.message}`);
      }
    }
    if (this.tasksService) {
      try { await this.tasksService.extractFromTurn(userId, agentId, userMessage, assistantResponse, turnAt); } catch {}
    }
    if (this.businessProfile) {
      try { await this.businessProfile.extractFromTurn(userId, agentId, userMessage, assistantResponse); } catch {}
    }
  }

  private async saveChatHistory(userId: string, agentId: string, userMsg: string, assistantMsg: string, tokensUsed = 0, sessionIdOverride?: string) {
    await this.saveUserMessageRow(userId, agentId, userMsg, sessionIdOverride);
    await this.saveAssistantMessageRow(userId, agentId, assistantMsg, tokensUsed, sessionIdOverride);
  }

  private async saveUserMessageRow(userId: string, agentId: string, userMsg: string, sessionIdOverride?: string) {
    const sessionId = sessionIdOverride || `${userId}_${agentId}`;
    const agentNum = /^\d+$/.test(agentId) ? parseInt(agentId, 10) : null;
    // Task 11: вставка gated на живой аккаунт (INSERT ... SELECT ... WHERE
    // EXISTS). Живой стрим, дописывающий ход после DELETE /webhook/profile,
    // не должен воскрешать строки истории (и ссылки на файлы) для удалённого
    // поколения. userId — ПОСЛЕДНИЙ параметр: позиции content/tokens, на
    // которые смотрят существующие спеки, не меняются.
    await this.pg.query(
      `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type)
       SELECT $1, 'human', $2, $3, 'text'
       WHERE EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $4 AND u.state = 'active')`,
      [sessionId, agentNum, userMsg, userId],
    );
  }

  private async saveAssistantMessageRow(userId: string, agentId: string, assistantMsg: string, tokensUsed = 0, sessionIdOverride?: string) {
    const sessionId = sessionIdOverride || `${userId}_${agentId}`;
    const agentNum = /^\d+$/.test(agentId) ? parseInt(agentId, 10) : null;
    // Gate — как в saveUserMessageRow (Task 11).
    await this.pg.query(
      `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type, tokens_used)
       SELECT $1, 'ai', $2, $3, 'text', $4
       WHERE EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $5 AND u.state = 'active')`,
      [sessionId, agentNum, assistantMsg, tokensUsed, userId],
    );
  }

  /**
   * Строка ленты веб-чата из другого канала. Личка Telegram-бота — тот же
   * разговор, что и веб (спека 2026-12-25-tg-bot-via-relay, раздел 1а):
   * сессия пары та же, `channel` отличает строки в ленте и в сводках.
   * Отдельно от saveUserMessageRow/saveAssistantMessageRow: их SQL и позиции
   * параметров сверяют существующие спеки. Gate на живой аккаунт — тот же
   * (Task 11), userId — последним параметром.
   * assistantId — id в форме веб-чата (число строкой или `custom:<id>`), не
   * имя ассистента: иначе строка уйдёт в другую сессию и в вебе не появится.
   */
  async saveChannelRow(
    userId: string,
    assistantId: string,
    role: 'human' | 'ai',
    content: string,
    channel: 'telegram',
    tokensUsed = 0,
  ): Promise<void> {
    const agentNum = /^\d+$/.test(assistantId) ? parseInt(assistantId, 10) : null;
    await this.pg.query(
      `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type, tokens_used, channel)
       SELECT $1, $2, $3, $4, 'text', $5, $6
       WHERE EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $7 AND u.state = 'active')`,
      [`${userId}_${assistantId}`, role, agentNum, content, tokensUsed, channel, userId],
    );
  }

  /**
   * Сколько Linkeon-токенов списать за ход SDK-пути.
   *
   * Источники по убыванию точности:
   *   1. стоимость хода по счёту CLI (turnCostUsd), но не меньше доли
   *      SDK_TURN_COST_FLOOR от формулы из usage (основной путь, с 15.10.2026);
   *   2. формула из usage — взвешенные токены плюс веб-поиски, если релей
   *      стоимость хода не прислал;
   *   3. стоимость хода или total_cost_usd, если usage не пришёл;
   *   4. длина ответа × множитель — последний рубеж, чтобы ход не стал бесплатным.
   *
   * costUsd (total_cost_usd) при пришедшем usage в сумму не входит, только в
   * лог — почему, сказано внутри. `usd` — сколько долларов легло в основу списания.
   *
   * sessionCostAsSource=false убирает шаг 3 для costUsd: у оборванного хода
   * (partial-billing.ts), упавшего на первом запросе, нет ни usage, ни
   * стоимости хода, и сумма ушла бы по total_cost_usd — у возобновлённой
   * сессии это стоимость ВСЕЙ сессии (14.10.2026 ход за $0.16 списан как
   * $6.21). В расклад (note) costUsd идёт как есть.
   */
  private computeSdkCharge(
    usage: SdkUsageTotals | null,
    costUsd: number,
    text: string,
    turnCostUsd: number | null = null,
    sessionCostAsSource = true,
  ): SdkCharge {
    const textLength = text.length;
    if (usage && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite5m || usage.cacheWrite1h)) {
      const weighted =
        usage.input * this.W_INPUT +
        usage.cacheRead * this.W_CACHE_READ +
        usage.cacheWrite5m * this.W_CACHE_WRITE_5M +
        usage.cacheWrite1h * this.W_CACHE_WRITE_1H +
        usage.output * this.W_OUTPUT;
      const impliedUsd = (weighted * this.SDK_INPUT_USD_PER_MTOK) / 1e6;
      const searchUsd = (usage.webSearch || 0) * this.WEB_SEARCH_USD;
      const usageUsd = impliedUsd + searchUsd;

      // Списываем по счёту CLI за ход (turnCostUsd), формула из usage — запасной
      // путь и страховка снизу. Решение владельца 15.10.2026.
      //
      // Почему не формула. Она переводит usage в доллары по цене Opus 5 ($5 за
      // миллион входных), а веб-чат с 23.09.2026 закреплён на claude-opus-5-5.
      // Её цену CLI знает (hasUnknownModelCost=false в cost-state) и за ту же
      // работу насчитывает меньше. Прогон по логу списаний прода (382 хода с
      // 14.10.2026) дал отношение счёта CLI к формуле: opus-5-5 — 0.49–0.80,
      // медиана 0.63; пробы мониторинга на Haiku — ровно 0.20; ни одного хода
      // дороже формулы. До 15.10 списание было max(формула, счёт CLI), и max
      // брал формулу всегда: на opus-5-5 в 1.25–2 раза дороже счёта, на Haiku —
      // в 5 раз. Первый алерт роста стоимости 15.10 — ход, где формула $2.70,
      // а CLI $1.66.
      //
      // Почему не usage вовсе. Верхний usage видит только запросы основной
      // модели. Мимо него проходят субагенты (проверено 2026-08-08 и снова
      // 13.10.2026) и внутренние запросы инструментов: WebSearch и WebFetch CLI
      // гоняет через Haiku и платит за поиск. Ход 13.10.2026 с четырьмя
      // субагентами и 192 поисками: usage — $1.57, счёт CLI за ход — $10.57. В
      // счёте CLI всё это есть.
      //
      // Брать счёт можно только из turnCostUsd, а не из costUsd. С Claude CLI
      // 2.1.280 (на релее с 23.09.2026) total_cost_usd у сессии, поднятой через
      // --resume, — стоимость ВСЕЙ сессии: CLI пишет в транскрипт записи
      // cost-state и продолжает счёт с последней. Максимум по costUsd брал эту
      // сумму за каждый ход: ход за $0.16 списан как $6.21 (жалоба 14.10.2026).
      // Релей вычитает из total_cost_usd запись cost-state, с которой CLI
      // продолжил сессию, и присылает разницу как turnCostUsd.
      //
      // Страховка — не меньше доли SDK_TURN_COST_FLOOR (0.15) от формулы. Это
      // защита от ошибки релея в том самом вычитании: 14.10 там уже была
      // поломка, в другую сторону. Сначала страховку поставили на 0.5, и по
      // тому же прогону она срабатывала на каждом ходе Haiku (0.20) и на части
      // ходов opus-5-5 (нижний край 0.49) — резала честный счёт. 0.15 ниже
      // цены любой из этих моделей, но ловит релей, приславший почти ноль.
      // Поэтому «взято=пол» в раскладе — повод смотреть на релей.
      //
      // Стоимость хода не пришла (релей старой сборки, не прочитался
      // транскрипт) — считаем по формуле целиком: основную модель она
      // переоценивает, субагентов и поиски Haiku не видит.
      const turnUsd = typeof turnCostUsd === 'number' && turnCostUsd > 0 ? turnCostUsd : 0;
      const floorUsd = this.SDK_TURN_COST_FLOOR * usageUsd;
      const billableUsd = turnUsd > 0 ? Math.max(turnUsd, floorUsd) : usageUsd;
      const taken: ChargeTaken = turnUsd <= 0 ? 'usage' : turnUsd >= floorUsd ? 'turn' : 'floor';
      const tokens = Math.max(1, Math.ceil(billableUsd * this.TOKENS_PER_USD));
      const note =
        `weighted=${Math.round(weighted)} implied=$${impliedUsd.toFixed(4)} ` +
        (searchUsd ? `поиски=$${searchUsd.toFixed(4)} ` : '') +
        (typeof turnCostUsd === 'number' ? `ход=$${turnCostUsd.toFixed(4)} ` : 'ход=? ') +
        `взято=${TAKEN_NOTE[taken]} ` +
        `сессия=$${costUsd.toFixed(4)}` +
        (usage.webSearch ? ` поисков=${usage.webSearch}` : '') +
        (usage.webFetch ? ` fetch=${usage.webFetch}` : '');
      return {
        tokens, usd: billableUsd, source: 'usage', note,
        taken, formulaUsd: usageUsd, turnUsd: typeof turnCostUsd === 'number' ? turnCostUsd : null,
      };
    }
    if (typeof turnCostUsd === 'number' && turnCostUsd > 0) {
      return {
        tokens: Math.ceil(turnCostUsd * this.TOKENS_PER_USD),
        usd: turnCostUsd,
        turnUsd: turnCostUsd,
        source: 'cost',
        note: `usage не пришёл, считаю по стоимости хода=$${turnCostUsd.toFixed(4)}`,
      };
    }
    if (sessionCostAsSource && costUsd > 0) {
      return {
        tokens: Math.ceil(costUsd * this.TOKENS_PER_USD),
        usd: costUsd,
        source: 'cost',
        note: `usage не пришёл, считаю по costUsd=$${costUsd.toFixed(4)}`,
      };
    }
    // Ни usage, ни costUsd — модель либо не работала вовсе, либо релей потерял
    // цифры. Различаем по тексту: проброс ошибки апстрима бесплатен, всё
    // остальное считаем по длине, иначе настоящая работа (в том числе
    // субагентная) окажется подарком при каждом сбое телеметрии.
    if (isUpstreamErrorReply(text)) {
      return {
        tokens: 0,
        usd: 0,
        source: 'length',
        note: 'ответ — проброс ошибки апстрима, не списываю',
      };
    }
    return {
      tokens: textLength * this.SDK_TEXT_MULTIPLIER,
      usd: 0,
      source: 'length',
      // costUsd > 0 сюда доходит только при sessionCostAsSource=false.
      note: costUsd > 0
        ? `ни usage, ни стоимости хода; сессия=$${costUsd.toFixed(4)} в счёт не идёт — откат на длину текста`
        : 'ни usage, ни costUsd — откат на длину текста',
    };
  }

  /**
   * Факты о ходе, которые доедут до истории списаний. Здесь они известны
   * целиком, а в token_transactions до этого уходило голое отрицательное
   * число: разбор списания на 862 673 токена (2026-08-10) пришлось собирать
   * из pm2-логов и транскриптов релея, хотя всё нужное было ровно тут.
   *
   * Число субагентов было бы полезнее длительности, но релей его в событии
   * `done` не присылает — пока считаем минуты работы за его прокси.
   */
  private async addTokenTask(
    userId: string,
    inputTokens: number,
    outputTokens: number,
    agentId?: string,
    facts?: ChargeFacts,
  ) {
    const executionId = Math.floor(Math.random() * 2000000000);
    const agentIdNum = agentId && /^\d+$/.test(agentId) ? parseInt(agentId, 10) : null;
    await this.pg.query(
      `INSERT INTO token_consumption_tasks (execution_id, user_id, status, agent_id, input_tokens, output_tokens, tokens_to_consume, metadata)
       VALUES ($1, $2, 'pending', $3, $4, $5, 0, $6)`,
      [executionId, userId, agentIdNum, inputTokens, outputTokens, facts ? JSON.stringify(facts) : null],
    );
  }

  /**
   * Алерт на аномально дорогой ход. Про ход юриста за $47 (169 208 токенов,
   * 23% его баланса за одно сообщение) мы узнали только потому, что полезли
   * смотреть логи руками — сам по себе такой ход ничем себя не обозначает.
   *
   * Смотрим на `charge.tokens`, а не на списанное: у сбоя, за который не
   * списали (partial-billing.ts), списано 0, и дорогой сбой иначе прошёл бы
   * молча — а он-то как раз и интересен.
   */
  private async alertExpensiveTurn(
    userId: string,
    assistantId: string,
    charge: { tokens: number; usd: number; note: string },
    chargedTokens: number,
  ) {
    if (charge.tokens < this.EXPENSIVE_TURN_ALERT_TOKENS) return;
    const balLeft = await this.pg
      .query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1', [userId])
      .then((r) => Number(r.rows[0]?.tokens ?? 0))
      .catch(() => -1);
    void sendTelegramAlert(
      `💸 <b>Дорогой ход</b>\n` +
      `Юзер: <code>${userId}</code>, ассистент ${assistantId}\n` +
      `Стоимость: <b>$${charge.usd.toFixed(2)}</b> → списано ${chargedTokens.toLocaleString('ru')} токенов\n` +
      `Остаток: ${balLeft < 0 ? 'н/д' : balLeft.toLocaleString('ru')}\n` +
      `<code>${charge.note}</code>`,
    ).catch(() => {});
  }

  /**
   * Алерт: ход списан по страховке — релей прислал за ход меньше доли
   * SDK_TURN_COST_FLOOR от формулы. Честный счёт CLI так низко не бывает (по
   * логу прода — от 0.20 формулы у Haiku), значит релей ошибся в вычитании
   * cost-state, и ходы, где страховка не дотянулась, списаны неверно тоже.
   *
   * Только за записанное списание (chargedTokens > 0) и не чаще раза в
   * FLOOR_ALERT_EVERY_MS: одна поломка релея бьёт по каждому ходу, сотня
   * одинаковых сообщений ничего не добавит. fire-and-forget.
   */
  private alertTurnCostFloor(userId: string, assistantId: string, charge: SdkCharge, chargedTokens: number): void {
    if (charge.taken !== 'floor' || chargedTokens <= 0) return;
    const now = Date.now();
    if (this.lastFloorAlertAt && now - this.lastFloorAlertAt < this.FLOOR_ALERT_EVERY_MS) return;
    this.lastFloorAlertAt = now;
    void sendTelegramAlert(
      `⚠️ <b>Страховка списания</b>: релей прислал за ход $${(charge.turnUsd ?? 0).toFixed(4)} ` +
      `при формуле $${(charge.formulaUsd ?? 0).toFixed(4)} (страховка ${this.SDK_TURN_COST_FLOOR}) — проверить релей\n` +
      `Юзер: <code>${userId}</code>, ассистент ${assistantId}\n` +
      `Списано по страховке: ${chargedTokens.toLocaleString('ru')} токенов. Следующий такой алерт — не раньше чем через 6 ч\n` +
      `<code>${charge.note}</code>`,
    ).catch(() => {});
  }

  /**
   * Потолок аварийного хода — медиана обычных ходов человека
   * (fallback-turn-cap.ts, решение владельца 22.12.2026). Экземпляр ленивый:
   * общая медиана кэшируется в нём на час, а pg в конструкторе ещё не нужен.
   */
  private fallbackCapsInst?: FallbackTurnCap;

  /** Потолок аварийного хода в токенах; null — потолка нет, ход по формуле. */
  fallbackTurnCap(userId: string): Promise<number | null> {
    this.fallbackCapsInst ??= new FallbackTurnCap(this.pg, this.logger);
    return this.fallbackCapsInst.forUser(userId);
  }

  /** Баланс пользователя в Linkeon-токенах. Для шлагбаумов перед дорогим ходом. */
  async getTokenBalance(userId: string): Promise<number> {
    const r = await this.pg.query('SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1', [userId]);
    return Number(r.rows[0]?.tokens || 0);
  }

  /**
   * Текст остановки на нуле — на языке пользователя (no-tokens-message.ts).
   *
   * Без .catch(): resolveUserLanguage сам ловит свои ошибки и отдаёт
   * DEFAULT_LANGUAGE (см. LanguageService.resolveUserLanguage) — вторая
   * защита здесь была мёртвым кодом (ревью качества 02.11, M7).
   */
  async noTokensReply(userId: string, requestLang?: string, opts: NoTokensOpts = {}): Promise<string> {
    const lang = await this.language.resolveUserLanguage(userId, requestLang);
    return noTokensMessage(lang, opts);
  }

  /**
   * Решение о списании за ход кабинета (partial-billing.ts). Снаружи — только
   * через turnChargeFor, вместе с суммой.
   *
   * text — весь текст хода, ушедший человеку. Служебный отказ CLI, долетевший
   * им целиком (looksCliFailure), — не ответ модели: решение идёт как
   * cli_fatal_text, которого нет в списке частичного списания, какую бы
   * причину ни прислал релей.
   */
  private turnBilling(text: string, d: TurnDelivery): BillingDecision {
    if (this.looksCliFailure(text)) return billingDecision({ ...d, failed: true, failReason: 'cli_fatal_text' });
    return billingDecision(d);
  }

  /**
   * Стоимость хода с вложениями — тем же методом, что и обычный ход чата.
   *
   * Публичная обёртка нужна контроллеру: он показывает число пользователю в
   * событии `end` ДО того, как ход сохранён. Формула одна на оба пути — иначе
   * повторяется история, из-за которой всё и затевалось. С 17.11.2026 все
   * пути зовут её через turnChargeFor — вместе с решением о списании.
   */
  computeUploadCharge(
    usage: SdkUsageTotals | null, costUsd: number, text: string, turnCostUsd: number | null = null,
    sessionCostAsSource = true,
  ) {
    return this.computeSdkCharge(usage, costUsd, text, turnCostUsd, sessionCostAsSource);
  }

  /**
   * Решение о списании и сумма за ход кабинета — одно правило на индикатор
   * «N токенов» в `end` и на точку списания, у веб-хода (streamUniversalAgent:
   * индикатор и persistResponse) и у хода с файлом (индикатор —
   * ChatController.uploadAndChat, списание — persistUploadTurn). Разойдись они
   * — человек увидел бы одно, а списалось бы другое.
   *
   * text — весь текст хода, ушедший человеку: по нему turnBilling узнаёт отказ
   * CLI. chargeText — текст для запасного пути по длине у обычного хода (по
   * умолчанию text): у веб-хода индикатор берёт сырой chunks.join(''), а
   * persistResponse — очищенный fullText, давнее различие.
   *
   * modelText — текст МОДЕЛИ (delta/text/result), без служебных реплик релея и
   * ссылок на файлы. «Пришедшее» и длина для запасного пути у оборванного хода
   * — по тому, что человек мог прочесть:
   * - без блоков product-action (модельные копии вычищаются из ответа) и
   *   утёкшего синтаксиса инструментов; stripLeakedToolSyntax заодно обрезает
   *   пробелы — релей шлёт и пустые text_delta («\n\n»), после них считает,
   *   что текст пошёл, и при обрыве отдаёт transient_after_partial;
   * - и только если в нём есть буква или цифра: одна разметка («**», «#»,
   *   «---») — не ответ.
   *
   * У оборванного хода costUsd (total_cost_usd) — не источник суммы: у
   * возобновлённой сессии это стоимость всей сессии (computeSdkCharge,
   * sessionCostAsSource). В расклад и метаданные списания он идёт как есть.
   *
   * fallbackCap — потолок аварийного хода (fallback-turn-cap.ts): ход отвечала
   * запасная модель, и списание не должно быть дороже обычного хода человека.
   * null — ход не аварийный или потолка нет. Вызывающий передаёт одно и то же
   * число индикатору и точке списания.
   *
   * tokens — сколько списать и показать: 0, если ход не тарифицируется.
   */
  turnChargeFor(
    turn: {
      text: string;
      chargeText?: string;
      failed: boolean;
      failReason: string;
      modelText: string;
      files: number;
    },
    usage: SdkUsageTotals | null,
    costUsd: number,
    turnCostUsd: number | null,
    fallbackCap: number | null = null,
  ): { billing: BillingDecision; charge: SdkCharge; tokens: number } {
    const visible = this.stripLeakedToolSyntax(stripProductActionBlocks(turn.modelText));
    const seen = /[\p{L}\p{N}]/u.test(visible) ? visible : '';
    const billing = this.turnBilling(turn.text, {
      failed: turn.failed, failReason: turn.failReason, modelChars: seen.length, files: turn.files,
    });
    // Через публичную обёртку, а не computeSdkCharge: её подменяет спек броска
    // посреди finally контроллера (chat.upload-chat-files.spec.ts).
    const charge = capFallbackCharge(
      billing.partial
        ? this.computeUploadCharge(usage, costUsd, seen, turnCostUsd, false)
        : this.computeUploadCharge(usage, costUsd, turn.chargeText ?? turn.text, turnCostUsd),
      fallbackCap,
    );
    return { billing, charge, tokens: billing.billable ? charge.tokens : 0 };
  }

  /**
   * Списание и сохранение хода с загруженными файлами
   * (`POST /webhook/agent/upload-and-chat`).
   *
   * До 06.09.2026 этот путь не тарифицировался вообще: обработчик загрузки —
   * отдельная реализация стрима, и она читала из события `done` только
   * `outputFiles`, а `usage` и `costUsd` выбрасывала. В историю и в индикатор
   * уходила ДЛИНА ОТВЕТА В СИМВОЛАХ, за которой не стояло ни одной транзакции.
   * Нашлось по жалобе «тяжёлый запрос, а списалось 2000»: пользователь
   * 70005550005 перевёл 7 страниц медицинских документов за $5.80 реального
   * расхода и не заплатил ничего. Таких ходов с апреля накопилось 640.
   *
   * Стоимость считается заново из `usage`/`costUsd`, а не принимается готовой:
   * метод должен уметь обнулить её сам (сбой без ответа, отказ CLI). Решение и
   * сумма — turnChargeFor, тот же вызов, по которому контроллер показал
   * индикатор в `end`.
   */
  async persistUploadTurn(p: {
    userId: string;
    assistantId: string;
    userMsg: string;
    assistantMsg: string;
    usage: SdkUsageTotals | null;
    costUsd: number;
    /** Стоимость хода по счёту CLI из `done`; нет — списание только по usage. */
    turnCostUsd?: number | null;
    /**
     * Потолок аварийного хода (fallback-turn-cap.ts) — тот же, с которым
     * контроллер показал индикатор в `end`. Не передан — потолка нет.
     */
    fallbackCap?: number | null;
    durationMs: number;
    turnFailed?: boolean;
    failReason?: string;
    /**
     * Текст МОДЕЛИ, ушедший человеку (delta/text/result), — без служебных
     * реплик релея, ссылок на файлы и заглушек (partial-billing.ts). Решает,
     * списывать ли оборванный ход, и идёт в запасной путь по длине. Не передан
     * — оборванный ход без файлов не списывается, как до 17.11.2026.
     */
    modelText?: string;
    /** Файлы хода, ушедшие человеку (outputFiles релея). */
    files?: number;
    /** Язык и сборка — для текста сбоя CLI на языке человека. */
    userLanguage?: string;
    storeBuild?: boolean;
    /**
     * Только строка человека: ход ждал релей за шлагбаумом выката, и его
     * перебило новое сообщение — оно несёт текст этого хода к модели, а
     * ответа у самого хода нет. Ни строки ассистента, ни списания.
     */
    userOnly?: boolean;
  }): Promise<number> {
    if (p.userOnly) {
      await this.saveUserMessageRow(p.userId, p.assistantId, p.userMsg);
      return 0;
    }
    let text = p.assistantMsg;
    let turnFailed = p.turnFailed === true;
    let failReason = p.failReason || '';
    // Решение и сумма — те же, по которым контроллер показал индикатор в `end`
    // (turnChargeFor, partial-billing.ts). Считаются по тексту ДО подмены
    // отказа CLI заглушкой ниже: по этому тексту turnBilling отказ и узнаёт.
    const { billing, charge, tokens: textCost } = this.turnChargeFor(
      { text, failed: turnFailed, failReason, modelText: p.modelText ?? '', files: p.files ?? 0 },
      p.usage, p.costUsd, p.turnCostUsd ?? null, p.fallbackCap ?? null,
    );

    // Защита в глубину, та же что в основном пути: служебный отказ CLI, долетевший
    // до нас целым ответом, пользователь не должен увидеть дословно и тем более
    // за него заплатить.
    //
    // cliRefusal — для метки журнала: отказ, узнанный по тексту, —
    // cli_fatal_text, какую бы причину ни прислал релей (turnBilling решает так
    // же). Как у веб-хода (persistResponse в streamUniversalAgent).
    let cliRefusal = false;
    if (this.looksCliFailure(text)) {
      this.logger.error(`CLI-отказ долетел как ответ на загрузку (${p.userId}_${p.assistantId}): ${text.slice(0, 120)}`);
      turnFailed = true;
      failReason = failReason || 'cli_fatal_text';
      cliRefusal = true;
      text = chatFailureText('cliFatal', p.userLanguage, { storeBuild: p.storeBuild });
    }

    // Решение владельца 17.11.2026 — то же, что в основном пути: оборванный
    // ход, после которого человек что-то получил, списывается по фактическому
    // расходу (billing[upload:partial:…]); сбой без ответа не выставляется.
    const logLine = !billing.billable
      ? `billing[upload:skipped:${cliRefusal ? 'cli_fatal_text' : failReason}]: ход без финального ответа — не тарифицирован, ` +
        `иначе списали бы ${charge.tokens} (${charge.note})`
      : billing.partial
        ? `billing[upload:partial:${billing.partial}:${charge.source}]: tokens=${textCost} ${charge.note}`
        : `billing[upload:${charge.source}]: tokens=${textCost} ${charge.note}`;
    if (turnFailed || charge.source === 'length') this.logger.warn(logLine);
    else this.logger.log(logLine);

    await this.alertExpensiveTurn(p.userId, p.assistantId, charge, textCost);

    // Лента одна и с «Чистым листом» (spec 2026-11-17-context-reset): ход с
    // файлом — всегда в `${userId}_${assistantId}`.
    await this.saveChatHistory(p.userId, p.assistantId, p.userMsg, text, textCost);
    // Оборванный ход с нулевым расходом (одни файлы, а в done ни usage, ни
    // стоимости) строку не пишет: планировщик (TokenAccountingService) поднял
    // бы 0 до минимума в 1 токен, а индикатор и история показали 0. Обычный
    // ход — как раньше. То же условие — у веб-хода.
    if (billing.billable && (textCost > 0 || !billing.partial)) {
      await this.addTokenTask(p.userId, 0, textCost, p.assistantId, {
        costUsd: Number(p.costUsd.toFixed(4)),
        turnCostUsd: typeof p.turnCostUsd === 'number' ? Number(p.turnCostUsd.toFixed(4)) : null,
        source: charge.source,
        taken: charge.taken,
        durationMs: p.durationMs,
        replyChars: text.length,
        ...(billing.partial ? { partial: billing.partial } : {}),
      });
      this.alertTurnCostFloor(p.userId, p.assistantId, charge, textCost);
      // Сторож роста стоимости — как в обычном ходе: только за записанным
      // списанием и без ожидания.
      void this.costGrowth?.recordTurn(
        { kind: 'chat', userId: p.userId, assistantId: p.assistantId },
        { tokens: textCost, usd: charge.usd, note: charge.note },
        { balance: () => this.getTokenBalance(p.userId) },
      );
    }
    return textCost;
  }

  // Лента одна (spec 2026-11-17-context-reset): история — всегда основной
  // сессии `<userId>_<assistantId>`. Fresh-сессии этот метод не читает: новые
  // пишут только пинги мониторинга (probe), старые листы людей переносит в
  // основную ленту разовый SQL (задача 10).
  async getChatHistory(userId: string, assistantId: string, limit = 30, offset = 0): Promise<{ messages: any[]; hasMore: boolean }> {
    const sessionId = `${userId}_${assistantId}`;
    const res = await this.pg.query(
      `SELECT id, sender_type, content, created_at, tokens_used, channel FROM custom_chat_history
       WHERE session_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [sessionId, limit + 1, offset],
    );
    const hasMore = res.rows.length > limit;
    const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const messages = rows.reverse().map(r => ({
      id: String(r.id),
      type: r.sender_type === 'human' ? 'user' : 'assistant',
      content: r.content,
      timestamp: r.created_at,
      tokensUsed: r.tokens_used || 0,
      // Пометка «из Telegram» в ленте (спека 2026-12-25-tg-bot-via-relay, 1а).
      // У веб-строк поля нет вовсе, а не `channel: null`: для них ответ прежний
      // байт в байт, и фронт с бэком выкатываются в любом порядке (там же).
      ...(r.channel ? { channel: r.channel } : {}),
    }));
    return { messages, hasMore };
  }

  async deleteChatHistory(userId: string, assistantId: string) {
    const sessionId = `${userId}_${assistantId}`;
    await this.pg.query(
      'DELETE FROM custom_chat_history WHERE session_id = $1',
      [sessionId],
    );
    return { success: true };
  }


}
