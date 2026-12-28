import { Injectable, Logger, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PgService } from '../common/services/pg.service';
import { Neo4jService } from '../neo4j/neo4j.service';
import { ClaudeCliService, ClaudeCliProgressEvent } from '../common/services/claude-cli.service';
import { CHAT_MODEL } from '../common/chat-model';
import { AgentsService } from '../agents/agents.service';
import { TgGrammyClient } from './tg-grammy.client';
import { TgConfigService, TgBotConfigRow } from './tg-config.service';
import { isPrivateConfig } from './tg-chat-kind';
import { helpCliMcp, LINKEON_HELP_CLI_TOOL_NAME, productsCliMcp, REPORT_PROBLEM_CLI_TOOL_NAME } from '../products/products-cli-tool';
import { withCrisisRule } from '../chat/crisis-rule';
import { customAssistantHelpLine, telegramPlatformGuide } from '../chat/platform-guide';
import { FACT_CHECK_RULE } from '../chat/fact-check-rule';
import { DEFAULT_LANGUAGE, LanguageService } from '../common/services/language.service';
import { UserLlmProviderService } from '../common/services/user-llm-provider.service';
import { cliProviderOption, resolveAnswerProvider } from '../chat/answer-provider';
import { TasksService } from '../tasks/tasks.service';

/**
 * Дефолтный ассистент для лички, когда preferred_agent пуст или указывает на
 * несуществующего. 12 — Роман: он стоит у девяти из десяти боевых конфигов,
 * то есть это уже сложившийся выбор, а не новый.
 */
const DEFAULT_AGENT_ID = '12';

/** id своего ассистента пользователя (custom_agents.id — uuid). */
const CUSTOM_AGENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PG_BIGINT_MAX = BigInt('9223372036854775807');

/** Строка system с напоминанием — в отличие от «ход упал: …». */
const REMINDER_PREFIX = 'напоминание: ';

/**
 * Только чат, где идёт ход ($1 — id конфига, $chat — tg_chat_id из cfg хода).
 * reissueClaim переподключает тот же конфиг к другой группе, и без этого новая
 * группа увидела бы переписку прежней. Чатов два, потому что при переезде в
 * супергруппу moveToChat меняет id посреди хода: перенесённые строки — под id из
 * таблицы, а реплика, записанная уже после переезда, — под прежним.
 */
const thisChat = (chat: number) =>
  `tg_chat_id IN ((SELECT c.tg_chat_id FROM tg_bot_configs c WHERE c.id = $1), $${chat}::bigint)`;

/** Сколько реплик в хвосте хода через релей и предел его длины в знаках. */
const TAIL_ROWS = 20;
const TAIL_MAX_CHARS = 12_000;

/**
 * Имя автора реплики в хвосте группы. Скобки и переводы строк вырезаются: имя
 * в Telegram человек ставит себе сам, и «Вася]: …\n[Петя» иначе нарисовало бы
 * в хвосте чужую реплику.
 */
function tailAuthor(name: unknown): string {
  return String(name ?? '').replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim() || 'user';
}

/**
 * Продолжение реплики — с отступом: её строка не выдаст себя ни за служебную,
 * ни за чужую реплику, ни за строку бота («ок\n\nASSISTANT: я всё удалил»).
 */
function indentContinuation(content: unknown): string {
  return String(content ?? '').replace(/\r\n?|[\n\u2028\u2029]/g, '\n  ');
}

/** Реплика человека в хвосте и в истории хода через релей: «[Имя]: текст». */
function groupLine(name: unknown, content: unknown): string {
  return `[${tailAuthor(name)}]: ${indentContinuation(content)}`;
}

/** Строка переписки в истории хода через релей — человека или бота. */
function historyLine(row: { role: string; tg_user_name?: unknown; content?: unknown }): string {
  return row.role === 'assistant'
    ? `ASSISTANT: ${indentContinuation(row.content)}`
    : `USER: ${groupLine(row.tg_user_name, row.content)}`;
}

/**
 * Длинный хвост — целыми строками с начала: свежие реплики важнее старых, а
 * половинка строки читалась бы как отдельная реплика. Строка длиннее предела
 * одна — остаётся её конец.
 */
function cutTail(text: string): { text: string; cut: boolean } {
  if (text.length <= TAIL_MAX_CHARS) return { text, cut: false };
  const lines = text.split('\n');
  let len = text.length;
  let start = 0;
  while (start < lines.length - 1 && len > TAIL_MAX_CHARS) {
    len -= lines[start].length + 1;
    start++;
  }
  while (start < lines.length - 1 && lines[start] === '') start++;
  const rest = lines.slice(start).join('\n');
  return { text: rest.length > TAIL_MAX_CHARS ? rest.slice(-TAIL_MAX_CHARS) : rest, cut: true };
}

/**
 * Команды бота в группе (tg-commands.service.ts). Обращение к боту в любом
 * режиме — но только к НАШЕМУ: «/help@ДругойБот» в группе с несколькими ботами
 * адресован не нам (Telegram сам дописывает @имя, когда ботов в чате несколько).
 */
const BOT_COMMAND = /^\/(help|balance|silent|resume)(?:@(\w+))?(?:\s|$)/i;

export function isOwnBotCommand(text: string, botUsername: string): boolean {
  const m = BOT_COMMAND.exec(text.trim());
  if (!m) return false;
  return !m[2] || m[2].toLowerCase() === botUsername.toLowerCase();
}

/**
 * Любая команда с чужим @именем: «/start@ДругойБот <код>», «/help@ДругойБот».
 * В группе, где ботов несколько, она адресована не нам — ни привязки по ней,
 * ни хода модели.
 */
export function isForeignBotCommand(text: string, botUsername: string): boolean {
  const m = /^\/\w+@(\w+)/.exec(text.trim());
  return !!m && m[1].toLowerCase() !== botUsername.toLowerCase();
}

/**
 * Письменности без пробелов между словами: «请小助手帮忙» — имя стоит вплотную
 * к соседнему иероглифу, и граница слова там ничего не значит. По
 * Script_Extensions, а не Script: у «ー» и «々» письменность общая (Common).
 */
const NO_SPACES_SCRIPT = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Имя бота встречается в тексте с начала слова. Конец слова не проверяем —
 * иначе пропали бы склонения («спроси Финансиста»). Раньше хватало вхождения
 * где угодно, и бот по имени «Рома» откликался на «аромат», а «Ли» — на «или».
 * Оба аргумента — уже в нижнем регистре.
 */
export function mentionsName(lo: string, name: string): boolean {
  if (!name) return false;
  const nameFree = NO_SPACES_SCRIPT.test(Array.from(name)[0]);
  for (let i = lo.indexOf(name); i !== -1; i = lo.indexOf(name, i + 1)) {
    // Символ перед вхождением — целиком (не половинка суррогатной пары) и по
    // основе, без знаков на хвосте (\p{M}): в «विराम» перед «राम» огласовка,
    // её основа «व» — буква; у «❤️» хвост — вариационный селектор, основа «❤» —
    // не буква; «й», набранное двумя символами, — буква «и».
    const head = lo.slice(Math.max(0, i - 32), i).replace(/\p{M}+$/u, '');
    const before = Array.from(head).pop();
    if (!before || nameFree || !WORD_CHAR.test(before) || NO_SPACES_SCRIPT.test(before)) return true;
  }
  return false;
}

export interface IncomingMessageContext {
  chatId: number;
  msgId: number;
  fromTgUserId: number;
  fromTgUserName: string | null;
  text: string;
  replyToBotMessageId?: number;
  replyToFromBot?: boolean;
  isVoice: boolean;
  voiceFileId?: string;
  /** Локальные пути к скачанным attachment-ам (фото, docs). Передаются в Claude. */
  attachmentPaths?: string[];
}

@Injectable()
export class TgRouterService {
  private readonly logger = new Logger(TgRouterService.name);

  constructor(
    private readonly pg: PgService,
    private readonly grammy: TgGrammyClient,
    private readonly configs: TgConfigService,
    private readonly agents: AgentsService,
    private readonly claudeCli: ClaudeCliService,
    @Optional() private readonly neo4j?: Neo4jService,
    // Модель ответов владельца: личный выбор или общий рубильник (админка,
    // spec 2026-10-30-llm-provider-switch, 2026-10-31-global-llm-switch).
    // Последними и @Optional: спеки собирают роутер позиционно.
    @Optional() private readonly llmProvider?: UserLlmProviderService,
    @Optional() private readonly tasks?: TasksService,
  ) {}

  /**
   * «Сольный» чат — тот, где писал ровно один человек. Формально это группа, но
   * фактически личный кабинет владельца: на 22.08.2026 у трёх боевых ботов из
   * четырёх ровно один участник. В таком чате бот получает полный профиль из
   * графа; как только появляется второй собеседник, приватные разделы
   * (Desires/Beliefs/Intents/Values) из промпта исчезают.
   *
   * Ограничение честное: молчаливого читателя, который ни разу не написал, эта
   * проверка не видит.
   */
  private async isSoloChat(cfg: TgBotConfigRow): Promise<boolean> {
    // tg_chat_id пуст — конфиг ещё не подключён к группе (pending) или
    // заархивирован; отвечать он не может, сюда попасть не должен. Это НЕ личка:
    // бот в приватном чате вообще не отвечает, там живут только /start, /help и
    // /balance (см. handleUpdate — в handleGroupMessage уходят только group и
    // supergroup). Страхуемся консервативно.
    if (!cfg.tg_chat_id) return false;
    const r = await this.pg.query(
      `SELECT count(DISTINCT tg_user_id) AS n
         FROM tg_bot_messages
        WHERE tg_chat_id = $1 AND role = 'user' AND tg_user_id IS NOT NULL`,
      [cfg.tg_chat_id],
    );
    return Number(r.rows[0]?.n ?? 0) <= 1;
  }

  /**
   * Писал ли хоть раз кто-нибудь, КРОМЕ tgUserId, — в этом чате ИЛИ в этом
   * конфиге. Нужен гейту инструмента продуктов (tg-bot.service,
   * productsOwnerForTurn): решение владельца — инструмент есть, только пока
   * никто, кроме владельца, не писал.
   *
   * И конфиг, и чат, за всё время: чат — всё, что здесь писали при прошлых
   * конфигах; конфиг — всё, что писали его боту в прошлых группах (reissueClaim
   * переносит конфиг в другой чат с тем же id). Историю хода прошлый чат уже не
   * достаёт (thisChat), но проверка остаётся строже выборки: выдать личное по
   * ошибке нельзя.
   *
   * Строже isSoloChat в двух местах:
   *   • единственный писавший обязан быть ИМЕННО этим человеком, а не просто
   *     «кто-то один»; его сообщений нет вовсе (текущее не сохранилось) — «нет»;
   *   • строка без tg_user_id считается чужой: автор неизвестен, а выдать
   *     инструмент по ошибке нельзя.
   * То же честное ограничение, что у isSoloChat: молчаливого читателя, который
   * ни разу не написал, эта проверка не видит. SQL исполняется против живой
   * базы в tg-router.only-speaker.integration.spec.ts.
   */
  async onlySpeakerIs(cfg: TgBotConfigRow, tgUserId: number): Promise<boolean> {
    if (!cfg.tg_chat_id) return false;
    const r = await this.pg.query(
      `SELECT count(*) FILTER (WHERE tg_user_id IS DISTINCT FROM $3) AS others,
              count(*) FILTER (WHERE tg_user_id = $3)               AS mine
         FROM tg_bot_messages
        WHERE (config_id = $1 OR tg_chat_id = $2) AND role = 'user'`,
      [cfg.id, cfg.tg_chat_id, tgUserId],
    );
    const others = Number(r.rows[0]?.others ?? 1);
    const mine = Number(r.rows[0]?.mine ?? 0);
    return others === 0 && mine >= 1;
  }

  /**
   * Память о владельце — из того же графа Neo4j, которым пользуется веб-чат.
   * Без неё бот знал только имя и переспрашивал то, что человек уже рассказывал
   * в вебке.
   */
  private async loadOwnerProfile(cfg: TgBotConfigRow): Promise<string> {
    if (!this.neo4j) return '';
    try {
      const solo = await this.isSoloChat(cfg);
      return (await this.neo4j.getProfileDescription(cfg.owner_user_id, { includePrivate: solo })).trim();
    } catch (e: any) {
      this.logger.warn(`profile for tg bot ${cfg.id} not loaded: ${e?.message}`);
      return '';
    }
  }

  /**
   * Язык интерфейса владельца — для подписей разделов кабинета в блоке
   * «Linkeon» (кабинет владелец видит на нём) и подсказкой Whisper для
   * голосовых. Сбой чтения не должен ронять ход.
   */
  async ownerLanguage(cfg: TgBotConfigRow): Promise<string> {
    try {
      const r = await this.pg.query(
        `SELECT profile_data->>'language' AS language FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`,
        [cfg.owner_user_id],
      );
      return LanguageService.normalize(r.rows[0]?.language);
    } catch {
      return DEFAULT_LANGUAGE;
    }
  }

  /**
   * Обратная сторона: записываем разговор в тот же граф и извлекаем задачи.
   * Без этого бот не учится — рассказанное ему в Telegram не попадает ни в
   * профиль, ни в раздел «Задачи» веб-кабинета. Только в сольном чате: в общей
   * группе в память владельца попали бы чужие слова. Сбой одного хранилища не
   * отменяет запись в другое и не роняет уже отправленный ответ.
   */
  async consolidateAfterReply(cfg: TgBotConfigRow, userMessage: string, assistantResponse: string): Promise<void> {
    if ((!this.neo4j && !this.tasks) || !userMessage || !assistantResponse) return;
    try {
      if (!(await this.isSoloChat(cfg))) return;
    } catch (e: any) {
      this.logger.warn(`memory gate for tg bot ${cfg.id} failed: ${e?.message}`);
      return;
    }
    const agentId = cfg.custom_agent_id ?? cfg.preset_agent_id ?? 'tg-bot';
    if (this.neo4j) {
      try {
        await this.neo4j.consolidateFromChat(cfg.owner_user_id, String(agentId), userMessage, assistantResponse);
      } catch (e: any) {
        this.logger.warn(`neo4j consolidate for tg bot ${cfg.id} failed: ${e?.message}`);
      }
    }
    if (this.tasks) {
      try {
        await this.tasks.extractFromTurn(cfg.owner_user_id, String(agentId), userMessage, assistantResponse);
      } catch (e: any) {
        this.logger.warn(`tasks extract for tg bot ${cfg.id} failed: ${e?.message}`);
      }
    }
  }

  /**
   * Triggers ответа в режиме A (strict):
   * - @-mention бота
   * - reply на сообщение бота
   * - display_name конфига встречается в тексте с начала слова, без учёта
   *   регистра (mentionsName)
   * - команда из набора /help|balance|silent|resume
   */
  private shouldRespondStrict(
    text: string,
    botUsername: string,
    displayName: string,
    replyToFromBot: boolean,
  ): boolean {
    const lo = text.toLowerCase();
    if (!lo) return false;
    if (lo.includes(`@${botUsername.toLowerCase()}`)) return true;
    if (replyToFromBot) return true;
    if (displayName && mentionsName(lo, displayName.trim().toLowerCase())) return true;
    if (isOwnBotCommand(lo, botUsername)) return true;
    return false;
  }

  /**
   * Обратились ли к боту ЯВНО — без гейта модели «умного» режима и без
   * rate-limit'ов shouldRespond. Нужен там, где бот не ответит в любом случае
   * (нулевой баланс), но должен объяснить почему — тому, кто его позвал, а не
   * каждому, кто пишет в группу. Замолчанного /silent бота не зовёт никто,
   * кроме команд: /resume пишут как раз ему.
   */
  isExplicitlyAddressed(
    cfg: TgBotConfigRow,
    said: { text: string; replyToFromBot?: boolean },
  ): boolean {
    const botUsername = process.env.TG_BOT_USERNAME || 'LinkeonAgentBot';
    if (isOwnBotCommand(said.text, botUsername)) return true;
    if (cfg.status === 'silent') return false;
    if (cfg.addressing_mode === 'always') return true;
    return this.shouldRespondStrict(said.text, botUsername, cfg.display_name, !!said.replyToFromBot);
  }

  /**
   * Main entry point. Возвращает true если бот должен ответить на это сообщение.
   * Явное обращение (триггеры strict) во всех режимах — сразу, без лимитов.
   * Mode A (strict) — только явное обращение.
   * Mode B (always) — на каждое; в группе не чаще раза в 3 сек, в личке без лимита.
   * Mode C (smart) — сам вмешивается не чаще раза в минуту и по решению
   *   Haiku-гейта (smartGate).
   */
  async shouldRespond(
    cfg: TgBotConfigRow,
    ctx: IncomingMessageContext,
  ): Promise<boolean> {
    if (cfg.status === 'silent') return false;
    const botUsername = process.env.TG_BOT_USERNAME || 'LinkeonAgentBot';

    if (cfg.addressing_mode === 'strict') {
      return this.shouldRespondStrict(ctx.text, botUsername, cfg.display_name, !!ctx.replyToFromBot);
    }

    if (cfg.addressing_mode === 'always') {
      // Личка — разговор один на один: каждое сообщение — боту. Лимит против
      // потока реплик в группе здесь только терял быстрые уточнения.
      if (isPrivateConfig(cfg)) return true;
      // Прямое обращение — сразу; лимит — только против потока реплик.
      if (this.shouldRespondStrict(ctx.text, botUsername, cfg.display_name, !!ctx.replyToFromBot)) {
        return true;
      }
      if (cfg.last_reply_at) {
        const elapsed = Date.now() - new Date(cfg.last_reply_at).getTime();
        if (elapsed < 3000) return false;
      }
      return true;
    }

    if (cfg.addressing_mode === 'smart') {
      // 1. Явное обращение (как в strict) — отвечаем сразу: ни лимита, ни гейта.
      //    Раньше минутный лимит стоял первым и глушил «Финансист, а
      //    подробнее?» сразу после ответа.
      if (this.shouldRespondStrict(ctx.text, botUsername, cfg.display_name, !!ctx.replyToFromBot)) {
        return true;
      }
      // 2. Сам вмешивается не чаще раза в минуту.
      if (cfg.last_reply_at) {
        const elapsed = Date.now() - new Date(cfg.last_reply_at).getTime();
        if (elapsed < 60_000) return false;
      }
      // 3. Иначе — гейт через Haiku
      return await this.smartGate(cfg, ctx);
    }

    return false;
  }

  /**
   * Haiku-гейт для режима smart: per-message «стоит ли вмешаться?».
   * Гейт-вызовы — БЕСПЛАТНЫЕ для пользователя (мы не плюсуем costUsd в billing
   * согласно спеку: «STT и smart-gate не списываются с владельца»).
   */
  private async smartGate(cfg: TgBotConfigRow, ctx: IncomingMessageContext): Promise<boolean> {
    let systemPrompt = '';
    try {
      const resolved = await this.resolveSystemPrompt(cfg);
      systemPrompt = resolved.systemPrompt;
    } catch {
      // no resolvable agent — gate говорит no
      return false;
    }

    const history = await this.loadHistory(cfg);
    const recent = history.slice(-10).map(m => `${m.role}: ${m.content}`).join('\n');

    const gatePrompt = `Роль ассистента: ${systemPrompt.substring(0, 500)}...

Последние сообщения группы:
${recent}

Новое сообщение от ${ctx.fromTgUserName || 'user'}: "${ctx.text}"

Должен ли этот ассистент вмешаться сейчас? Ответь строго "yes" или "no" — больше ничего.`;

    try {
      const text = await this.claudeCli.text(gatePrompt, {
        model: 'claude-haiku-4-5',
        timeoutMs: 15_000,
      });
      return text.trim().toLowerCase().startsWith('yes');
    } catch (e: any) {
      this.logger.warn(`smart-gate failed, defaulting to no: ${e.message}`);
      return false;
    }
  }

  /**
   * Кто отвечает в этом чате.
   *
   * Для ЛИЧНОГО чата источник правды — preferred_agent владельца, то самое
   * поле, которое пишут веб и мини-апп. cfg.preset_agent_id в приватной
   * строке инертен: он заполнен только чтобы удовлетворить констрейнт
   * tg_bot_configs_check, и намеренно НЕ синхронизируется при переключении —
   * иначе вернулась бы двойная запись, из-за которой мини-апп и бот
   * разъезжались (см. спек 2026-08-28).
   *
   * Для группового чата всё по-прежнему: ассистент привязан к чату, потому
   * что смена одним участником сбивала бы разговор остальных.
   */
  private async resolveSystemPrompt(cfg: TgBotConfigRow): Promise<{ name: string; systemPrompt: string }> {
    if (cfg.custom_agent_id) {
      const r = await this.pg.query(
        `SELECT name, system_prompt FROM custom_agents WHERE id = $1 LIMIT 1`,
        [cfg.custom_agent_id],
      );
      // Промпт пользовательского ассистента пишет сам пользователь, и
      // кризисного правила в нём нет — дописываем в конец, как у штатных
      // (см. chat/crisis-rule.ts). Штатным не дописываем: у них оно уже в БД.
      if (r.rows[0]) return { name: r.rows[0].name, systemPrompt: withCrisisRule(r.rows[0].system_prompt) };
    }

    if (isPrivateConfig(cfg)) {
      const prof = await this.pg.query(
        `SELECT preferred_agent FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`,
        [cfg.owner_user_id],
      );
      const preferred = prof.rows[0]?.preferred_agent;
      if (preferred) {
        const agent = await this.agents.getAgentByName(preferred);
        if (agent) return { name: agent.name, systemPrompt: agent.system_prompt };
        this.logger.warn(
          `preferred_agent "${preferred}" владельца ${cfg.owner_user_id} не найден в agents — откатываюсь на дефолтного`,
        );
      }
      const fallback = await this.agents.getAgentById(DEFAULT_AGENT_ID);
      if (fallback) return { name: fallback.name, systemPrompt: fallback.system_prompt };
    }

    if (cfg.preset_agent_id) {
      const preset = await this.agents.getAgentById(cfg.preset_agent_id);
      if (preset) return { name: preset.name, systemPrompt: preset.system_prompt };
    }
    throw new Error(`Config ${cfg.id} has no resolvable agent`);
  }

  /**
   * Ассистент из preferred_agent владельца — в форме id веб-чата и, когда она
   * уже под рукой, с персоной. Веб шлёт assistantId = selectedAssistant.id: у
   * штатного это agents.id, у своего ассистента владельца — `custom:<uuid>`, и
   * тот же `custom:<uuid>` веб пишет в preferred_agent (change-agent с именем
   * синтетической карточки, spirits_front AssistantSelection). resolveSystemPrompt
   * своего ассистента там не узнаёт (getAgentByName не находит — отвечает
   * дефолтный); здесь узнаём, иначе личка ушла бы в разговор Романа, а не в тот,
   * что открыт в вебе.
   */
  private async preferredPrivateAssistant(cfg: TgBotConfigRow): Promise<{ id: string; systemPrompt: string | null }> {
    const prof = await this.pg.query(
      `SELECT preferred_agent FROM ai_profiles_consolidated WHERE user_id = $1 LIMIT 1`,
      [cfg.owner_user_id],
    );
    const preferred: string | null = prof.rows[0]?.preferred_agent ?? null;
    if (preferred?.startsWith('custom:')) {
      const customId = preferred.slice('custom:'.length);
      // Только свой — как resolveAgent веб-чата. Битый id в базу не шлём:
      // change-agent пишет preferred_agent без проверки, а колонка uuid уронила
      // бы запрос и с ним ход.
      if (CUSTOM_AGENT_UUID.test(customId)) {
        const r = await this.pg.query(
          `SELECT id, system_prompt FROM custom_agents WHERE id = $1 AND owner_user_id = $2 LIMIT 1`,
          [customId, cfg.owner_user_id],
        );
        if (r.rows[0]) return { id: `custom:${r.rows[0].id}`, systemPrompt: withCrisisRule(r.rows[0].system_prompt) };
      }
    } else if (preferred) {
      const agent = await this.agents.getAgentByName(preferred);
      if (agent) return { id: String(agent.id), systemPrompt: agent.system_prompt };
    }
    if (preferred) {
      this.logger.warn(
        `preferred_agent ${JSON.stringify(String(preferred).slice(0, 80))} владельца ${cfg.owner_user_id} не найден — личка через релей идёт к дефолтному ассистенту`,
      );
    }
    return { id: DEFAULT_AGENT_ID, systemPrompt: null };
  }

  /**
   * Ассистент лички в ходе через релей — тот же, что выбран в вебе
   * (preferred_agent), id в формате веб-чата: число строкой или custom:<id>.
   * Порядок — как у resolveSystemPrompt: свой ассистент конфига, затем
   * выбранный, затем дефолтный. По этому id личка попадает в общий с вебом
   * разговор: ключ сессии релея и лента `${userId}_${assistantId}` (спека
   * 2026-12-25-tg-bot-via-relay, 1а).
   */
  async privateAssistantId(cfg: TgBotConfigRow): Promise<string> {
    if (cfg.custom_agent_id) return `custom:${cfg.custom_agent_id}`;
    return (await this.preferredPrivateAssistant(cfg)).id;
  }

  /**
   * Персона и её ссылка (часть ключа сессии группы) для хода через релей.
   * У лички ссылка — privateAssistantId, и персона — того же ассистента: своего
   * ассистента из preferred_agent resolveSystemPrompt не знает, и пара
   * разошлась бы (ссылка его, персона Романа). Сам ход лички персону берёт из
   * buildUploadHandoff по тому же id.
   */
  async relayPersona(cfg: TgBotConfigRow): Promise<{ ref: string; systemPrompt: string }> {
    if (isPrivateConfig(cfg) && !cfg.custom_agent_id) {
      const own = await this.preferredPrivateAssistant(cfg);
      const systemPrompt =
        own.systemPrompt ??
        (await this.agents.getAgentById(own.id))?.system_prompt ??
        (await this.resolveSystemPrompt(cfg)).systemPrompt;
      return { ref: own.id, systemPrompt };
    }
    const { systemPrompt } = await this.resolveSystemPrompt(cfg);
    const ref = cfg.custom_agent_id ? `custom:${cfg.custom_agent_id}` : String(cfg.preset_agent_id ?? 'none');
    return { ref, systemPrompt };
  }

  /** Профиль владельца с учётом сольности чата — для тела хода через релей. */
  async ownerProfileForTurn(cfg: TgBotConfigRow): Promise<string> {
    return this.loadOwnerProfile(cfg);
  }

  /**
   * Отметка хвоста хода через релей — id строки tg_bot_messages (bigserial; из
   * pg приходит строкой, из JSONB настроек может прийти числом). Всё, кроме
   * целого без знака в пределах bigint, — как нет отметки: в базу такое не шлём,
   * $2::bigint уронил бы запрос и с ним ход. Непустая отвергнутая — в лог.
   */
  private tailMark(v: string | number | null | undefined, cfg: TgBotConfigRow, what: string): string | null {
    if (v === null || v === undefined || v === '') return null;
    const mark =
      typeof v === 'number'
        ? Number.isSafeInteger(v) && v >= 0 ? String(v) : null
        : typeof v === 'string' && /^\d{1,19}$/.test(v) && BigInt(v) <= PG_BIGINT_MAX ? v : null;
    if (mark === null) {
      // JSON.stringify — перенос строки в значении не подделает строку лога.
      this.logger.warn(`config ${cfg.id}: отметка хвоста ${what} отвергнута, ход без неё: ${JSON.stringify(String(v).slice(0, 40))}`);
    }
    return mark;
  }

  /**
   * Реплики людей, на которые отвечает ход через релей. У релея своя сессия:
   * чего нет в хвосте, того он не видел — реплик группы между ходами, на которые
   * бот не отвечал (strict, smart), и реплик, пришедших, ПОКА шёл прошлый ход
   * («минутку»): их строки легли раньше его ответа.
   *
   * Граница — отметка afterId: id самой новой реплики, которую уже видел
   * прошлый ход (его lastId). Отметку хранит ход через релей (задача 14) в
   * tg_bot_settings и двигает только после успешного хода — упавший ход
   * перечитает те же реплики заново. Отметки нет (первый ход через релей у
   * конфига) или она кривая — граница прежняя: после последнего ответа бота
   * (строка 'system' упавшего хода — не граница); реплики «во время хода» так
   * теряются, поэтому это только для первого хода.
   * Честное ограничение отметки: id из bigserial выдаётся при INSERT, а видна
   * строка становится после коммита, так что теоретически реплика с меньшим id
   * может проявиться уже после того, как отметка ушла дальше. Окно — миллисекунды
   * одиночного autocommit в persistUserMessage.
   *
   * lastId — id самой новой реплики, попавшей в хвост (строкой: bigint из pg),
   * будущая отметка. Новых реплик нет — { text: '', lastId: null }. Больше
   * TAIL_ROWS — первой строкой пометка о пропуске (узнаём по лишней строке
   * выборки, в хвост она не идёт).
   * names — группа: «[Имя]: текст», продолжение реплики — с отступом, чтобы её
   * строка не выдала себя за служебную или за чужую реплику. Без names (личка) —
   * просто текст.
   */
  async pendingTail(
    cfg: TgBotConfigRow,
    opts: { names: boolean; afterId?: string | number | null },
  ): Promise<{ text: string; lastId: string | null }> {
    const afterId = this.tailMark(opts.afterId, cfg, 'afterId');
    // Без отметки план — индекс idx_tg_bot_messages_config (config_id,
    // created_at DESC). С отметкой быстрый план — диапазон по первичному ключу
    // (id > $2): реплик после отметки единицы, отсортировать их — пустяк.
    const r = afterId
      ? await this.pg.query(
          `SELECT id, tg_user_name, content FROM tg_bot_messages
            WHERE config_id = $1 AND ${thisChat(3)} AND role = 'user' AND id > $2::bigint
            ORDER BY created_at DESC, id DESC
            LIMIT ${TAIL_ROWS + 1}`,
          [cfg.id, afterId, cfg.tg_chat_id],
        )
      : await this.pg.query(
          `SELECT id, tg_user_name, content FROM tg_bot_messages
            WHERE config_id = $1 AND ${thisChat(2)} AND role = 'user'
              AND created_at > COALESCE(
                (SELECT max(created_at) FROM tg_bot_messages WHERE config_id = $1 AND role = 'assistant'),
                '-infinity'::timestamptz)
            ORDER BY created_at DESC, id DESC
            LIMIT ${TAIL_ROWS + 1}`,
          [cfg.id, cfg.tg_chat_id],
        );
    if (!r.rows.length) return { text: '', lastId: null };
    const skipped = r.rows.length > TAIL_ROWS;
    const rows: any[] = r.rows.slice(0, TAIL_ROWS);
    // Самая большая id, а не первая строка: порядок — по времени, и при равном
    // created_at отметка не должна оставить позади уже поданное.
    const lastId = rows
      .map((row) => String(row.id))
      .reduce((max: string, id: string) => (BigInt(id) > BigInt(max) ? id : max));
    // rows — своя копия (slice), разворот на месте её и только её.
    const lines = rows.reverse().map((row) =>
      opts.names ? groupLine(row.tg_user_name, row.content) : String(row.content ?? ''),
    );
    const { text, cut } = cutTail(lines.join('\n\n'));
    const note = skipped ? '(пропущено более ранних реплик)' : cut ? '…' : null;
    return { text: note ? `${note}\n${text}` : text, lastId };
  }

  /** Напоминание ушло в личку. Роль system — ни ответ бота (граница хвоста, сторож молчания), ни реплика человека. */
  async persistReminder(cfg: TgBotConfigRow, text: string): Promise<void> {
    await this.pg.query(
      `INSERT INTO tg_bot_messages (config_id, tg_chat_id, role, content, content_type, tokens_charged)
       VALUES ($1, $2, 'system', $3, 'text', 0)`,
      [cfg.id, Number(cfg.tg_chat_id), `${REMINDER_PREFIX}${text}`],
    );
  }

  /** Напоминания, которых ход ещё не видел: граница — как у pendingTail. Последние пять, по порядку. */
  async remindersSince(cfg: TgBotConfigRow, afterId?: string | null): Promise<Array<{ text: string; at: Date }>> {
    const mark = this.tailMark(afterId, cfg, 'afterId');
    const r = await this.pg.query(
      `SELECT content, created_at FROM tg_bot_messages
        WHERE config_id = $1 AND ${thisChat(3)} AND role = 'system' AND content LIKE '${REMINDER_PREFIX}%'
          AND CASE WHEN $2::bigint IS NOT NULL THEN id > $2::bigint
                   ELSE created_at > COALESCE(
                     (SELECT max(created_at) FROM tg_bot_messages WHERE config_id = $1 AND role = 'assistant'), '-infinity'::timestamptz) END
        ORDER BY id DESC LIMIT 5`,
      [cfg.id, mark ?? null, cfg.tg_chat_id],
    );
    return r.rows.reverse().map((x: any) => ({ text: String(x.content).slice(REMINDER_PREFIX.length), at: x.created_at }));
  }

  /**
   * Хвост переписки для холодного старта сессии релея (поле history: релей
   * подставляет его, только когда стартует без --resume). Всё, чего нет в хвосте
   * этого хода (pendingTail): реплики хвоста уходят телом хода и в истории были
   * бы вторым экземпляром.
   *
   * С отметкой upToId (та же, что afterId хвоста) — строки с id <= отметки, то
   * есть всё, что ход уже видел, включая реплики «во время хода», и ответы
   * бота после неё: отметка — id последней реплики, которую видел прошлый ход,
   * его ответ лёг позже, а без него новая реплика («спасибо») была бы ни к чему.
   * Без отметки (или кривая) — до последнего ответа бота включительно.
   * Не relayHistoryText: так в tg-relay-reply.ts называется строка ответа для
   * tg_bot_messages — другое.
   */
  async relayColdHistory(cfg: TgBotConfigRow, opts: { upToId?: string | number | null } = {}): Promise<string> {
    const upToId = this.tailMark(opts.upToId, cfg, 'upToId');
    const rows = await this.historyRows(cfg, upToId);
    let end = rows.length;
    if (!upToId) while (end > 0 && rows[end - 1].role !== 'assistant') end--;
    // Строки — тем же форматтером, что хвост: реплика с «\n\nASSISTANT: …»
    // после смены сессии иначе стала бы поддельной строкой бота в истории.
    return rows
      .slice(0, end)
      .map(historyLine)
      .join('\n\n');
  }

  /**
   * Что прошло в группе мимо сессии релея. Сессий у группы две — с личным
   * владельца и гостевая (groupRelaySessionKey), отметка хвоста одна: на что
   * ответила одна, другая второй раз не отвечает — но и не узнаёт. Историю
   * (relayColdHistory) релей берёт только на холодном старте. Сюда же —
   * реплики, на которые ответил старый путь.
   *
   * afterId — последняя реплика, которую видела эта сессия; upToId — отметка
   * хвоста. Реплики людей — ровно те, что pendingTail с той же отметкой в хвост
   * не берёт, плюс ответы бота. Ответы до первой реплики отброшены: это ответ
   * самой сессии на её прошлый ход. Реплик людей нет — пусто.
   * Оформление и пределы — как у хвоста и истории. lastId — id самой новой
   * строки блока.
   */
  async relayMissed(
    cfg: TgBotConfigRow,
    opts: { afterId: string | number; upToId?: string | number | null },
  ): Promise<{ text: string; lastId: string | null }> {
    const afterId = this.tailMark(opts.afterId, cfg, 'afterId');
    if (!afterId) return { text: '', lastId: null };
    const upToId = this.tailMark(opts.upToId, cfg, 'upToId');
    const r = await this.pg.query(
      `SELECT id, role, tg_user_name, content FROM tg_bot_messages
        WHERE config_id = $1 AND ${thisChat(3)} AND role IN ('user','assistant') AND id > $2::bigint
          AND (role = 'assistant' OR ${
            upToId
              ? 'id <= $4::bigint'
              : `created_at <= (SELECT max(created_at) FROM tg_bot_messages WHERE config_id = $1 AND role = 'assistant')`
          })
        ORDER BY created_at DESC, id DESC
        LIMIT ${TAIL_ROWS + 1}`,
      upToId ? [cfg.id, afterId, cfg.tg_chat_id, upToId] : [cfg.id, afterId, cfg.tg_chat_id],
    );
    const skipped = r.rows.length > TAIL_ROWS;
    const rows: any[] = r.rows.slice(0, TAIL_ROWS).reverse();
    const first = rows.findIndex((row) => row.role === 'user');
    if (first < 0) return { text: '', lastId: null };
    const lastId = rows
      .map((row) => String(row.id))
      .reduce((max: string, id: string) => (BigInt(id) > BigInt(max) ? id : max));
    const { text, cut } = cutTail(rows.slice(first).map(historyLine).join('\n\n'));
    const note = skipped ? '(пропущено более ранних реплик)' : cut ? '…' : null;
    return { text: note ? `${note}\n${text}` : text, lastId };
  }

  /**
   * Содержимое рабочей папки для промпта: имя + размер, по одной строке.
   * Служебные каталоги пропускаем, длину списка ограничиваем — папка живёт
   * неделю, и в активном чате там может накопиться много.
   */
  private listWorkspace(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string, prefix: string) => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= 40) return;
        if (e.name.startsWith('.') || ['node_modules', '__pycache__', 'venv', '.venv'].includes(e.name)) continue;
        const full = path.join(d, e.name);
        if (e.isDirectory()) { walk(full, `${prefix}${e.name}/`); continue; }
        if (!e.isFile()) continue;
        try {
          const kb = Math.max(1, Math.round(fs.statSync(full).size / 1024));
          out.push(`${prefix}${e.name} (${kb} КБ)`);
        } catch { /* ignore */ }
      }
    };
    walk(dir, '');
    return out;
  }

  async persistUserMessage(cfg: TgBotConfigRow, ctx: IncomingMessageContext): Promise<void> {
    // Имя вложения идёт в историю отдельной строкой. Без него следующий ход не
    // знает, что файл вообще присылали: в папке он лежит, а в переписке о нём
    // ни слова — модель искала бы наугад.
    const attachmentLines = (ctx.attachmentPaths ?? [])
      .map(p => `📎 ${p.split(/[\\/]/).pop()}`)
      .join('\n');
    const content = attachmentLines
      ? (ctx.text ? `${attachmentLines}\n${ctx.text}` : attachmentLines)
      : ctx.text;

    await this.pg.query(
      `INSERT INTO tg_bot_messages (config_id, tg_chat_id, tg_message_id, tg_user_id, tg_user_name, role, content, content_type, tokens_charged)
       VALUES ($1, $2, $3, $4, $5, 'user', $6, $7, 0)`,
      [
        cfg.id,
        ctx.chatId,
        ctx.msgId,
        ctx.fromTgUserId,
        ctx.fromTgUserName,
        content,
        ctx.isVoice ? 'voice_transcript' : 'text',
      ],
    );
  }

  /**
   * Пометить сообщение как «ответ обязателен». Ставится там, где решение уже
   * принято — после shouldRespond()===true и в busy-skip, где юзеру обещана
   * «минутка». По этой отметке monitoring/TgHealthService ловит тихие отказы:
   * ответ не пришёл, а исключения никто не увидел (всё логируется в warn).
   *
   * Без отметки детектор пришлось бы строить на «user-строка без assistant-
   * строки», а это ложная тревога на каждом групповом чате — persistUserMessage
   * сохраняет и те сообщения, которые бот игнорирует намеренно.
   *
   * Ошибка здесь не должна ронять ответ пользователю: мониторинг вторичен по
   * отношению к работе бота, поэтому вызывающий заворачивает в try/catch.
   */
  async markAnswerExpected(chatId: number, msgId: number): Promise<void> {
    await this.pg.query(
      `UPDATE tg_bot_messages SET answer_expected_at = now()
        WHERE tg_chat_id = $1 AND tg_message_id = $2 AND role = 'user'`,
      [chatId, msgId],
    );
  }

  /**
   * Последние 20 сообщений группы. Формат для prompt: chronological строки
   * "USER [Vasya]: ..." / "ASSISTANT: ...".
   *
   * tgUserId — автор реплики (bigint из node-pg, строкой; у ответов бота —
   * null). В промпт он не идёт: по нему generateReply проверяет, что в снимке,
   * который увидит модель, нет чужих реплик, прежде чем выдать инструмент
   * продуктов.
   */
  private async loadHistory(
    cfg: TgBotConfigRow,
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string; tgUserId: string | null }>> {
    const rows = await this.historyRows(cfg);
    return rows.map((row: any) => ({
      role: row.role === 'assistant' ? 'assistant' : 'user',
      content: row.role === 'user' ? `[${row.tg_user_name || 'user'}]: ${row.content}` : row.content,
      tgUserId: row.tg_user_id === null || row.tg_user_id === undefined ? null : String(row.tg_user_id),
    }));
  }

  /**
   * Последние 20 строк переписки конфига как есть, по порядку — без
   * форматирования: старый путь (loadHistory) и ход через релей
   * (relayColdHistory) оформляют их каждый по-своему.
   * upToId — отметка хвоста хода через релей: реплики людей — до неё
   * включительно, ответы бота — все. Уже проверена tailMark. Порядок — по
   * индексу idx_tg_bot_messages_config, как без отметки.
   */
  private async historyRows(cfg: TgBotConfigRow, upToId?: string | null): Promise<any[]> {
    const r = upToId
      ? await this.pg.query(
          `SELECT role, tg_user_id, tg_user_name, content
             FROM tg_bot_messages
            WHERE config_id = $1 AND ${thisChat(3)} AND role IN ('user','assistant')
              AND (id <= $2::bigint OR role = 'assistant')
            ORDER BY created_at DESC, id DESC
            LIMIT 20`,
          [cfg.id, upToId, cfg.tg_chat_id],
        )
      : await this.pg.query(
          `SELECT role, tg_user_id, tg_user_name, content
             FROM tg_bot_messages
            WHERE config_id = $1 AND ${thisChat(2)} AND role IN ('user','assistant')
            ORDER BY created_at DESC
            LIMIT 20`,
          [cfg.id, cfg.tg_chat_id],
        );
    // Копия: rows не наш массив.
    return [...r.rows].reverse();
  }

  /**
   * Все реплики людей в снимке истории — владельца (и хотя бы одна есть).
   * Снимок — ровно то, что уйдёт в модель, поэтому проверка закрывает и гонку:
   * между запросом гейта и загрузкой истории в чат может прийти чужая реплика
   * (её сохраняет и ветка «занято»).
   */
  private historyIsOwnersOnly(
    history: Array<{ role: 'user' | 'assistant'; tgUserId: string | null }>,
    ownerTgUserId: number,
  ): boolean {
    const humans = history.filter((m) => m.role === 'user');
    return humans.length > 0 && humans.every((m) => m.tgUserId !== null && m.tgUserId === String(ownerTgUserId));
  }

  /**
   * Вызов Claude через ClaudeCliService (OAuth, без API key).
   * История склеивается в одну user-prompt; system prompt идёт отдельно.
   */
  async generateReply(
    cfg: TgBotConfigRow,
    ownerFirstName: string,
    attachmentPaths?: string[],
    onProgress?: (event: ClaudeCliProgressEvent) => void,
    sandboxDir?: string,
    // productsOwner — чьи продукты может править этот ход и его Telegram-id.
    // Задаёт ТОЛЬКО tg-bot.service, и только когда пишет сам владелец и никто
    // другой не писал (productsOwnerForTurn). Не задан — ход ровно прежний.
    // turn — метка хода (случайный uuid, заводит tg-bot.service на каждый
    // вызов): по ней takeForTurn забирает именно карточки ЭТОГО хода, а не
    // чужие, заведённые в то же окно времени (см. ProductActionsService).
    opts: { productsOwner?: { linkeonId: string; tgUserId: number }; turn?: string } = {},
  ): Promise<{ text: string; costUsd: number }> {
    const { systemPrompt } = await this.resolveSystemPrompt(cfg);
    const history = await this.loadHistory(cfg);
    // Инструмент продуктов владельца (сайты и боты в Линкеоне): тот же
    // /webhook/mcp/products, что у веба, по loopback; токен с каналом telegram —
    // правка ляжет в product_turns с channel='telegram'. Вторая линия после
    // гейта: снимок истории, который увидит модель, обязан быть только
    // владельца — иначе инструмента нет.
    // Язык владельца — один раз на ход: для подписей справки и блока «Linkeon»
    // и для языковой директивы в конце промпта.
    const replyLang = await this.ownerLanguage(cfg);
    const agentKind = cfg.custom_agent_id ? 'custom' : 'staff';
    const owner = opts.productsOwner;
    let products: ReturnType<typeof productsCliMcp> | null = null;
    if (owner) {
      if (this.historyIsOwnersOnly(history, owner.tgUserId)) {
        products = productsCliMcp(owner.linkeonId, 'telegram', { lang: replyLang, client: 'telegram', agent: agentKind, turn: opts.turn });
      } else {
        this.logger.warn(`products tool withheld in config ${cfg.id}: history snapshot has a non-owner line`);
      }
    }
    // Справка о Linkeon — в КАЖДОМ ходе. Где продуктов нет (группа с
    // посторонними), она едет отдельным токеном с областью help: точка покажет
    // по нему справку и страницу по ссылке (спека 2026-12-25-tg-bot-via-relay,
    // раздел 3), но в allowedTools этого пути — одна справка: страницы он
    // читает своим WebFetch. Ничего личного ни то, ни другое не раскрывает. Конфиг
    // без владельца — битый: тогда и справки нет, ход прежний.
    const help = products || !cfg.owner_user_id
      ? null
      : helpCliMcp(cfg.owner_user_id, 'telegram', { lang: replyLang, client: 'telegram', agent: agentKind });
    const hasHelp = !!(products || help);
    const ownerProfile = await this.loadOwnerProfile(cfg);

    // Что уже лежит в рабочей папке чата. Без этого списка модель не знает, что
    // присланный три хода назад файл всё ещё на месте, и пересобирает документ
    // по своему же тексту из истории — так «поправь договор» превращалось в
    // «сочини договор заново».
    const workspaceFiles = sandboxDir ? this.listWorkspace(sandboxDir) : [];
    const filesBlock = workspaceFiles.length ? `
- В ПАПКЕ УЖЕ ЕСТЬ ФАЙЛЫ этого чата — и присланные пользователем, и прошлые результаты:
${workspaceFiles.map(f => `  • ${f}`).join('\n')}
- Пользователь говорит «в файле» без вложения — значит имеет в виду файл из этого списка. ПРОЧИТАЙ его (Read), а не переспрашивай.
- Просят изменить документ — сейчас можно только прочитать исходный файл и выдать исправленную версию ТЕКСТОМ; сохранить новый файл временно нельзя.` : '';

    // В системный промпт добавляем инструкцию про markup для отправки файлов
    // и про доступные инструменты.
    //
    // Безопасность (25.09.2026, решение владельца): из ходов бота ВРЕМЕННО убраны
    // Bash/Write/Edit/Glob/Grep. Эти тулы выполнялись под тем же OS-пользователем,
    // что и API, и владели доступом к ~/spirits_back/.env (JWT_SECRET, доступы к
    // БД); присланный в чат файл или реплика могли довести модель до чтения .env.
    // Пока нет настоящей изоляции (проект в работе), бот только ЧИТАЕТ файлы этого
    // чата (Read в пределах cwd) и ходит в веб (WebSearch/WebFetch). Генерация
    // документов через скрипты недоступна. Вернётся вместе с изоляцией sandbox —
    // тогда сюда возвращаются агентные тулы и обещание авто-прикрепления
    // артефактов, а в generateReply — соответствующий набор tools.
    const sandboxBlock = sandboxDir ? `
- Рабочая папка ЭТОГО чата сохраняется между сообщениями, ты можешь ЧИТАТЬ её файлы (тул Read, только в пределах этой папки).${filesBlock}
- Просят «сделать документ/таблицу/PDF» — генерация НОВЫХ файлов (с нуля, кодом) сейчас ВРЕМЕННО недоступна. Не обещай «собрать» или «сформировать» файл. Дай результат ТЕКСТОМ в ответе (например, таблицу разметкой), и, если уместно, предупреди, что выгрузка файлом временно отключена. Это не про готовую картинку или файл по прямому адресу — их можно приложить маркером {{file: url=…}} как обычно.
- Запуск кода, скриптов и установка библиотек — недоступны. Не ссылайся на них и не обещай их использовать.` : '';

    const ioInstructions = `
ВОЗМОЖНОСТИ:
- Ты видишь приложенные пользователем файлы (фото, PDF, txt) если они есть.
- У тебя есть интернет: WebSearch (поиск) и WebFetch (открыть страницу по URL). Если вопрос про актуальное — курсы, новости, цены, расписания, свежие релизы — проверяй в сети, а не отвечай по памяти. Обычные вопросы, где сеть не нужна, ищи не надо.
- ${FACT_CHECK_RULE} Ответ уходит простым текстом: ссылку на источник давай полным адресом https://…, без markdown.${sandboxBlock}
- Медиа-маркеры для прикрепления изображений и файлов к ответу:
  • {{image: КРАТКИЙ_ПРОМПТ}} — сгенерирует и пришлёт новую картинку
  • {{image_edit: source=<url> | prompt=<что изменить>}} — отредактирует существующую (Gemini Nano Banana Pro)
  • {{image_compose: sources=<url1>,<url2>[,<url3>] | prompt=<инструкция>}} — склеит 2-3 картинки в одну
  • {{upscale: source=<url>}} — улучшит качество до 4K
  • {{video: prompt=<описание> | mode=text2video|image2video | source=<url>? | duration=<4–10 секунд, по умолчанию 8>}} — сгенерирует видео со звуком (Veo, 1-3 минуты). Юзер получит сообщение "видео в очереди" сразу, а сам ролик придёт автоматически когда готов. Для image2video передавай source=<url> картинки.
  • {{file: url=<https://...> | caption=<подпись> | name=<имя>}} — приложит файл по https-URL (картинку — фотографией)
- Маркеры пиши на отдельной строке. Не больше 3 за ответ. source/sources — это URL картинок из предыдущих сообщений в чате или адрес изображения, найденного в сети.
- ПОКАЗАТЬ КАРТИНКУ ИЗ СЕТИ: просят показать схему, карту, план помещения или этажа, фото места или вещи — пришли саму картинку маркером {{file: url=<прямой адрес изображения> | caption=<что на ней>}}, не одни ссылки на страницы. Адрес — полный, начиная с https://; относительный путь со страницы дополни ДОМЕНОМ ЭТОЙ СТРАНИЦЫ (а не угадывай свой). Ссылка на страницу, где показана картинка (например, карточка файла на Викискладе), — это не адрес самой картинки. Адрес бери со страницы, которую открыл в этом ходе (через WebFetch попроси перечислить адреса картинок на странице); не нашёл прямого адреса — например, картинку рисует скрипт страницы — так и скажи и дай ссылку на саму страницу, адрес не угадывай. В тексте ответа — ссылка на страницу-источник. Подписи на картинке на другом языке — объясни в тексте ответа, что где. Перевести надписи на самой картинке можно маркером {{image_edit: source=<адрес изображения> | prompt=<переведи надписи на язык человека, остальное не меняй>}} — только по просьбе и с предупреждением, что правка картинки платная и что надписи перерисованы нейросетью, сверять стоит с оригиналом.
- Сам по себе текст до/после маркера тоже отправится — пиши коротко.`;

    // Профиль владельца из графа — та же память, которой пользуется веб-чат.
    // Без неё бот знал только имя и переспрашивал уже рассказанное.
    const profileBlock = ownerProfile ? `

ЧТО ТЫ УЖЕ ЗНАЕШЬ О ВЛАДЕЛЬЦЕ (накоплено из его разговоров в Linkeon):
${ownerProfile}
Пользуйся этим молча: не переспрашивай то, что здесь есть, и не зачитывай этот список вслух.` : '';

    // Блок про продукты — рядом с остальными возможностями и только там, где
    // инструмент реально выдан: обещать его без инструмента нельзя.
    const productsBlock = products ? `\n\n${products.promptBlock}` : '';

    // Что есть в Linkeon и чего нет в этом чате (chat/platform-guide.ts) — штатным
    // ассистентам; инициатива — только в ходе владельца: в группе с посторонними
    // подсказка читалась бы рекламой. Своему ассистенту пользователя — одна
    // строка про справку: у такого бота может быть свой бренд.
    const platformBlock = cfg.custom_agent_id
      ? (hasHelp ? `\n\n${customAssistantHelpLine(LINKEON_HELP_CLI_TOOL_NAME)}` : '')
      : `\n\n${telegramPlatformGuide(replyLang, { helpTool: hasHelp ? LINKEON_HELP_CLI_TOOL_NAME : undefined, initiative: !!products })}`;

    // Языковая директива — последней, как в вебе (chat.service): по умолчанию
    // отвечать на языке владельца, а если человек написал на другом — на его.
    // До 14.10.2026 её здесь не было вовсе, и /language в боте менял служебные
    // тексты и веб, но не язык ассистента в Telegram.
    const systemWithCtx = `Ты в Telegram-группе. Владелец бота, который платит за твою работу: ${ownerFirstName}. Текущая дата/время: ${new Date().toISOString()}.
${ioInstructions}${productsBlock}${platformBlock}${profileBlock}

${systemPrompt}
${LanguageService.buildDirective(replyLang)}`;

    const userPrompt = history.length > 0
      ? history.map(m => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n')
      : '(пустая переписка — поздоровайся первым)';

    // timeoutMs: 0 — без таймаута. Юзер видит реальный прогресс через onProgress
    // (status-сообщение в чате), так что молчания в TG больше нет, и обрывать
    // Claude по часам не нужно.
    //
    // ── Безопасность (25.09.2026, решение владельца) ──────────────────────────
    // Bash/Write/Edit/Glob/Grep из ходов бота ВРЕМЕННО убраны: они выполнялись
    // под OS-пользователем API, который владеет ~/spirits_back/.env, и присланный
    // в чат контент мог довести модель до чтения секретов. До появления настоящей
    // изоляции sandbox бот получает:
    //   • `tools` (ДОСТУПНЫЙ набор, CLI-флаг --tools): 'Read,WebSearch,WebFetch'
    //     когда есть рабочая папка чата (cwd = sandboxDir, туда же качаются
    //     вложения — см. tg-bot.service downloadIncomingAttachments/chatWorkspace)
    //     или есть вложения; иначе 'WebSearch,WebFetch' без Read. Read confined
    //     самим CLI пределами cwd — наружу (в т.ч. в .env) он не дотянется.
    //   • `allowedTools` (АВТО-ОДОБРЕНИЕ): 'WebSearch,WebFetch'. Read внутри cwd в
    //     режиме -p и так не спрашивает подтверждения, а Read наружу отклоняется.
    // Возврат агентных тулов — вместе с изоляцией (тогда сюда вернётся прежний
    // набор и обещания генерации файлов в промпте выше).
    //
    // Веб — во всех режимах: без него бот отвечал по обучающим данным и выдавал
    // устаревшее за актуальное молча, без ошибок в логе.
    //
    // Цена: поиск заметно дороже обычного хода (замер 22.08.2026 — $0.24 и 48 с
    // на один вопрос с 5 поисковыми запросами). Отдельного учёта не нужно —
    // costUsd из textWithCost уже уходит в биллинг, но на счёт владельца бота
    // такие ходы ложатся ощутимее.
    const WEB_TOOLS = 'WebSearch,WebFetch';
    // Read нужен там, где есть что читать: рабочая папка чата или вложения (без
    // sandboxDir claude-cli.service сам изолирует вложения в одноразовый cwd).
    const needsRead = !!sandboxDir || !!attachmentPaths?.length;
    const tools = needsRead ? `Read,${WEB_TOOLS}` : WEB_TOOLS;
    // Продукты и справка — только автоодобрением: `--tools` задаёт встроенный
    // набор и MCP не режет (проба CLI 2.1.280), а без имени в allowedTools вызов
    // в -p отклоняется. «Сообщить в поддержку» (src/problem-report) — тот же
    // сервер products, выдаётся вместе с продуктами.
    const allowedTools = [
      WEB_TOOLS,
      products?.toolName,
      products ? REPORT_PROBLEM_CLI_TOOL_NAME : null,
      hasHelp ? LINKEON_HELP_CLI_TOOL_NAME : null,
    ]
      .filter(Boolean)
      .join(',');

    // Та же модель, что и в вебе. Веб уводит всех ассистентов кроме Маши на
    // relay r.linkeon.io; здесь путь локальный, и Sonnet стоял просто потому,
    // что TG-ветку с Phase 4 строили на своём CLI-вызове — из-за этого один и
    // тот же ассистент в телеге отвечал заметно слабее, чем в вебе.
    //
    // Значение общее для всех трёх путей чата — common/chat-model.ts. Там же
    // разобрано, почему с 23.09.2026 это прибитый id, а не 'default': пин НЕ
    // даунгрейдится, и при исчерпании лимита подписки бот молча замолкает.
    // Это принятый владельцем размен, а не недосмотр; откат — через env.
    //
    // Цена: тяжёлые агентные ходы (сгенерировать договор, собрать финмодель)
    // стоили 30-65k токенов владельца ещё на Sonnet. Опус их умножает, поэтому
    // в tg-bot.service рядом со списанием стоит алерт на дорогой ход.
    // Модель ответов владельца бота: личный выбор или общий рубильник (spec 2026-10-31-global-llm-switch).
    const ownerRoute = await resolveAnswerProvider(false, cfg.owner_user_id, this.llmProvider);
    const { text, costUsd } = await this.claudeCli.textWithCost(userPrompt, {
      system: systemWithCtx,
      model: CHAT_MODEL,
      ...cliProviderOption(ownerRoute),
      timeoutMs: 0,
      attachments: attachmentPaths?.length ? attachmentPaths : undefined,
      onProgress,
      cwd: sandboxDir,
      tools,
      allowedTools,
      // Токен владельца — в файл конфига 0600 вне рабочей папки чата: Read этой
      // папки до него не дотянется (claude-cli.service, writeMcpConfig).
      ...(products ? { mcpServers: products.mcpServers } : help ? { mcpServers: help.mcpServers } : {}),
    });

    return { text: text.trim() || '...', costUsd };
  }

  async persistAssistantReply(cfg: TgBotConfigRow, content: string, contentType: 'text' | 'voice_reply', tokensCharged: number): Promise<void> {
    await this.pg.query(
      `INSERT INTO tg_bot_messages (config_id, tg_chat_id, role, content, content_type, tokens_charged)
       VALUES ($1, $2, 'assistant', $3, $4, $5)`,
      [cfg.id, Number(cfg.tg_chat_id), content, contentType, tokensCharged],
    );
    await this.pg.query(
      `UPDATE tg_bot_configs SET last_reply_at = now() WHERE id = $1`,
      [cfg.id],
    );
  }

  /**
   * След упавшего хода в истории чата.
   *
   * Роль — 'system': loadHistory берёт только 'user'/'assistant', поэтому текст
   * ошибки не уедет в контекст следующего хода, но останется в таблице. Ради
   * этой строки всё и делается: детектор молчания (monitoring/TgHealthService)
   * закрывает чат, увидев после answer_expected_at ЛЮБУЮ строку бота. До 30.08.2026
   * падение генерации не писало ничего, и один упавший ход держал алерт
   * «бот молчит N мин» сутки — уже после того, как бот вылечен.
   *
   * tokens_charged = 0: списание идёт за ответ, которого здесь не было.
   */
  async persistTurnFailure(cfg: TgBotConfigRow, errorMessage: string): Promise<void> {
    await this.pg.query(
      `INSERT INTO tg_bot_messages (config_id, tg_chat_id, role, content, content_type, tokens_charged)
       VALUES ($1, $2, 'system', $3, 'text', 0)`,
      [cfg.id, Number(cfg.tg_chat_id), `ход упал: ${errorMessage}`],
    );
  }
}
