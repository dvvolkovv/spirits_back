import { Injectable, Logger, Optional } from '@nestjs/common';
import { TimezoneService } from '../common/services/timezone.service';
import { instantToLocal, userTimeBlock } from '../common/timezone';
import { PgService } from '../common/services/pg.service';
import { UserLlmProviderService } from '../common/services/user-llm-provider.service';
import { ChannelTurnResult, ChatService } from '../chat/chat.service';
import { resolveAnswerProvider } from '../chat/answer-provider';
import { linkeonRelayFields } from '../chat/linkeon-relay-fields';
import { productsRelayFields } from '../chat/products-relay-fields';
import type { LinkeonToolTokenOpts } from '../mcp/linkeon-tool.token';
import { TgBotConfigRow } from './tg-config.service';
import { TgRouterService } from './tg-router.service';
import { TgRelayMode, TgRelaySettings, relayRouteFor } from './tg-relay-settings';
import { isPrivateConfig } from './tg-chat-kind';
import { readRelayFiles, skippedFilesNote } from './tg-relay-files';
import {
  TELEGRAM_GUEST_NOTE, buildGroupSystemPrompt, buildGroupTurnMessage, groupRelaySessionKey, telegramPrivateNote,
} from './tg-relay-prompt';

/** Сколько личка ждёт конца хода в вебе, прежде чем сказать «напишите позже». */
export const WEB_WAIT_MS = 30 * 60 * 1000;
const LEGACY_BRIEF_MAX = 12_000;
const legacyKey = (configId: string) => `private_legacy:${configId}`;
/**
 * Отметка хвоста — id самой новой реплики tg_bot_messages, которую видел
 * прошлый успешный ход через релей (TgRouterService.pendingTail, afterId).
 */
const tailKey = (configId: string) => `relay_tail:${configId}`;
/**
 * Последняя реплика группы, которую видела сессия релея. Отметка хвоста одна на
 * группу, а сессий две (с личным и гостевая): разница между ними — то, что прошло
 * мимо этой сессии (TgRouterService.relayMissed). Личке не нужна: её разговор
 * общий с вебом.
 */
const seenKey = (relaySid: string) => `relay_seen:${relaySid}`;
/**
 * Отметка файлов папки чата, которые уже получила сессия релея (readRelayFiles):
 * { sent: workspaceFileMark[] }. Ключ — ключ сессии, ушедший в ход: другая
 * сессия (другой ассистент, «Очистить чат», гостевой ход группы) получит папку
 * заново. Хранится не больше WS_SENT_MAX последних записей.
 */
const wsKey = (relaySid: string) => `relay_ws:${relaySid}`;
const WS_SENT_MAX = 500;
/** sent из отметки; нет отметки или в ней не то — пусто. */
const sentList = (v: any): string[] =>
  Array.isArray(v?.sent) ? v.sent.filter((m: unknown): m is string => typeof m === 'string') : [];

/** Разговор лички занят ходом в веб-чате дольше WEB_WAIT_MS. */
export class TgWebBusyError extends Error {
  constructor() {
    super('web conversation busy');
    this.name = 'TgWebBusyError';
  }
}

export interface TgRelayTurnInput {
  cfg: TgBotConfigRow;
  ownerFirstName: string;
  /** Личные инструменты этому ходу (правило 26.09 — productsOwnerForTurn). */
  personal: boolean;
  attachments: string[];
  workspace: string | null;
  /** Метка хода (uuid) — по ней забираются карточки продуктов и видео этого хода. */
  turn: string;
  onTool: (tool: string, input?: string) => void;
  /** Личка ждёт конца хода в вебе — показать статус. */
  onWaitingWeb?: () => void;
  /** Ждали веб-ход и дождались — ход начинается: снять статус ожидания. */
  onWebIdle?: () => void;
}

export interface TgRelayTurnOutput {
  text: string;
  failed: boolean;
  failReason?: string;
  tokens: number;
  usd: number;
  files: Array<{ name: string; url: string }>;
  /** Задания видео хода (ChannelTurnResult.videoJobIds) — их доставляет очередь бота. */
  videoJobIds: string[];
  /** Общий с вебом разговор (личка): куда писать ответ в ленту. Группа — null. */
  conversation: { assistantId: string } | null;
}

/**
 * Ход Telegram-бота через релей — те же инструменты, что в веб-чате (спека
 * 2026-12-25-tg-bot-via-relay-design.md). Личка — общий с вебом разговор:
 * ключ сессии, персона и хвост из ChatService.buildUploadHandoff. Группа —
 * своя сессия и свой промпт (tg-relay-prompt.ts). Сам ход — runChannelTurn.
 */
@Injectable()
export class TgRelayTurnService {
  private readonly logger = new Logger(TgRelayTurnService.name);

  constructor(
    private readonly pg: PgService,
    private readonly settings: TgRelaySettings,
    private readonly router: TgRouterService,
    private readonly chat: ChatService,
    // Модель ответов владельца — как у роутера: последним и @Optional, спеки
    // собирают сервис позиционно. Без него — Claude.
    @Optional() private readonly llmProvider?: UserLlmProviderService,
    @Optional() private readonly timezones?: TimezoneService,
  ) {}

  /**
   * Путь хода по переключателю и правам хода; режим — вместе с путём, одним
   * чтением настроек. Отметку хвоста после хода старым путём режим не решает:
   * clearTailMark зовётся в любом, и в off тоже.
   */
  async routeFor(personal: boolean): Promise<{ mode: TgRelayMode; route: 'relay' | 'legacy' }> {
    const mode = await this.settings.mode();
    return { mode, route: relayRouteFor(mode, personal) };
  }

  /**
   * Ход через релей. Упавший ход (r.failed) — результат, а не бросок. Наружу
   * бросается:
   *   • TgWebBusyError — личка: ход в веб-чате не кончился за WEB_WAIT_MS;
   *   • RelaySessionBusyError (из runChannelTurn) — сессия занята: в общий
   *     разговор успел войти веб-ход после ожидания, или у группы ещё идёт
   *     прошлый ход;
   *   • прочие Error — сбой запроса или потока релея до done (runChannelTurn),
   *     сбой базы при сборке хода (хвост, история, персона).
   * При любом броске отметка хвоста не двигается, реплика в ленту веба не
   * пишется и блок «до объединения» остаётся к подаче — следующий ход подаст
   * всё заново. Видео, заказанное до обрыва, вызывающий ищет сам:
   * videoJobsForTurn(cfg, i.turn).
   */
  async generate(i: TgRelayTurnInput): Promise<TgRelayTurnOutput> {
    const lang = await this.router.ownerLanguage(i.cfg);
    return isPrivateConfig(i.cfg) ? this.privateTurn(i, lang) : this.groupTurn(i, lang);
  }

  /**
   * Ход ушёл старым путём (переключатель, права) — отметка хвоста устарела:
   * следующий ход через релей с ней не увидел бы реплик, на которые ответил
   * старый путь, и, наоборот, считал бы поданным то, чего релей не видел.
   * Без отметки граница прежняя — после последнего ответа бота. Зовётся после
   * каждого хода старым путём, поэтому пишет, только если отметка была. Сбой
   * чтения или записи — в журнал, ход старым путём не роняет.
   */
  async clearTailMark(cfg: TgBotConfigRow): Promise<void> {
    const key = tailKey(String(cfg.id));
    try {
      if ((await this.settings.getJson<{ lastId: string } | null>(key))?.lastId == null) return;
      // Удаления в TgRelaySettings нет: null читается как «отметки нет» (readTailMark).
      await this.settings.setJson(key, null);
    } catch (e: any) {
      this.logger.warn(`отметка хвоста не сброшена (config ${cfg.id}): ${e?.message}`);
    }
  }

  /**
   * Видео хода, брошенного до результата (обрыв потока, сеть): generate_video
   * мог успеть завести оплаченное задание. Метка — та же, что ушла в generate.
   * Не бросает (ChatService.videoJobsForTurn).
   */
  async videoJobsForTurn(cfg: TgBotConfigRow, turn: string): Promise<string[]> {
    return this.chat.videoJobsForTurn(cfg.owner_user_id, turn);
  }

  /**
   * Ответ лички — в ленту веба: тот же разговор (раздел 1а). Файлы — строками
   * «Скачать», видео — метками [VIDEO_JOB:<id>] в конце, по одной на строку,
   * как их пишет поток веба (chat.service): по ним фронт рисует плеер. Так же
   * предложения календаря: в вебе та же карточка, подтвердить можно в любом
   * месте. Ничего этого нет (ход из одних инструментов) — ничего: пустая
   * строка ai в ленте — не ответ, а воронка посчитала бы её ответом
   * (monitoring/product/funnel.service.ts).
   */
  async recordConversationReply(
    cfg: TgBotConfigRow, assistantId: string, text: string, files: Array<{ name: string; url: string }>, tokens: number,
    videoJobIds: string[], proposalIds: string[] = [],
  ): Promise<void> {
    const lines = files.map((f) => `[Скачать ${f.name}](${f.url})`);
    const videos = videoJobIds.map((id) => `[VIDEO_JOB:${id}]`);
    const proposals = proposalIds.map((id) => `[CALENDAR_PROPOSAL:${id}]`);
    const content = [text.trim(), lines.join('\n'), videos.join('\n'), proposals.join('\n')].filter(Boolean).join('\n\n');
    if (!content) return;
    await this.chat.saveChannelRow(cfg.owner_user_id, assistantId, 'ai', content, 'telegram', tokens);
  }

  /** Права токена Linkeon и метка хода — в подписи (раздел 3; метка — для видео хода). */
  private linkeonOpts(i: TgRelayTurnInput): LinkeonToolTokenOpts {
    return { channel: 'telegram', scope: i.personal ? 'full' : 'guest', turn: i.turn };
  }

  /**
   * Токен продуктов. Срок у него — потолок хода и 5 минут (CHANNEL_TOOL_TOKEN_TTL_SECONDS,
   * 33 минуты): выпускать после ожидания веб-хода, иначе личка, прождавшая до
   * WEB_WAIT_MS (30 минут), ушла бы на релей с токеном при смерти.
   */
  private productsFields(i: TgRelayTurnInput, lang: string, custom: boolean) {
    return productsRelayFields(
      i.cfg.owner_user_id,
      {
        lang,
        client: 'telegram',
        agent: custom ? 'custom' : 'staff',
        ...(i.personal ? { turn: i.turn } : { scope: 'help' as const }),
      },
      'telegram',
    );
  }

  private async privateTurn(i: TgRelayTurnInput, lang: string): Promise<TgRelayTurnOutput> {
    const owner = i.cfg.owner_user_id;
    let assistantId = await this.router.privateAssistantId(i.cfg);
    let handoff = await this.chat.buildUploadHandoff({ userId: owner, assistantId });
    let waited = false;
    const idle = await this.chat.waitConversationIdle(handoff.sessionId, owner, assistantId, WEB_WAIT_MS, async (ms) => {
      if (!waited) {
        waited = true;
        // Статус в чате — вторичен: его сбой не должен стоить хода.
        try {
          i.onWaitingWeb?.();
        } catch (e: any) {
          this.logger.warn(`статус ожидания веб-хода не показан (config ${i.cfg.id}): ${e?.message}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
    if (!idle) throw new TgWebBusyError();
    if (waited) {
      // Без этого ход без инструментов так и висел бы со статусом ожидания веба.
      try {
        i.onWebIdle?.();
      } catch (e: any) {
        this.logger.warn(`статус начала хода после ожидания веба не показан (config ${i.cfg.id}): ${e?.message}`);
      }
      // Ждали до WEB_WAIT_MS: в вебе могли нажать «Очистить чат» (другой ключ
      // сессии) или сменить ассистента, а закончившийся веб-ход — загрузить
      // файлы (uploadContext). Собираем заново. Занята новая пара —
      // runChannelTurn честно бросит RelaySessionBusyError.
      assistantId = await this.router.privateAssistantId(i.cfg);
      handoff = await this.chat.buildUploadHandoff({ userId: owner, assistantId });
    }

    // Файлы — после ожидания: за полчаса в папке могли появиться новые, а
    // буферы до 50 МБ незачем держать в памяти всё ожидание. Отметка — по
    // ключу до последней проверки согласия: после неё await нельзя. Сменит
    // она ключ (согласие поменялось в эти миллисекунды) — отметка запишется
    // под новым ключом, и недоданное новой сессии уйдёт следующим ходом.
    const wsSent = await this.readWorkspaceSent(i.cfg, handoff.sessionId);
    const { files, skipped, sentMarks } = await readRelayFiles(i.attachments, i.workspace, wsSent);
    const mark = await this.readTailMark(i.cfg);
    await this.migrateLegacyPrivate(i.cfg, assistantId);
    const brief = await this.legacyBrief(i.cfg);
    const tail = await this.router.pendingTail(i.cfg, { names: false, afterId: mark });
    const own = i.personal ? await this.ownerContext(owner) : { tz: null, calendar: false };
    const reminded = i.personal ? await this.remindedNote(i.cfg, mark, own.tz) : '';
    // Модель — запрос в базу, поэтому до последней проверки согласия ниже.
    const route = await resolveAnswerProvider(false, owner, this.llmProvider);
    const talerid = i.personal ? await this.chat.taleridAgentFields(owner) : null;
    // Свой ассистент может прийти и из preferred_agent, не только из конфига.
    const products = this.productsFields(i, lang, assistantId.startsWith('custom:'));
    // Последняя проверка согласия на профиль — последним await перед отправкой:
    // отзыв согласия в окне между проверкой и отправкой унёс бы блоки профиля
    // на релей. Токен Linkeon — после неё (без await): fs_key считается от
    // ключа сессии, а проверка может его сменить.
    handoff = await this.chat.finalizeUploadHandoffForDispatch(owner, handoff);
    const linkeon = linkeonRelayFields(owner, handoff.sessionId, this.linkeonOpts(i));
    const message = [
      brief, handoff.uploadContext, own.tz ? userTimeBlock(own.tz) : '', telegramPrivateNote(own.calendar),
      i.personal ? '' : TELEGRAM_GUEST_NOTE, skippedFilesNote(skipped), reminded, tail.text,
    ]
      .filter(Boolean)
      .join('\n\n');

    const r = await this.chat.runChannelTurn({
      userId: owner,
      relaySid: handoff.sessionId,
      conversationAssistantId: assistantId,
      systemPrompt: handoff.systemPrompt,
      history: handoff.history,
      message,
      files,
      products,
      linkeon,
      talerid,
      provider: route.provider,
      onTool: i.onTool,
      billingContext: 'tg',
      alertAssistantId: assistantId,
    });
    if (!r.failed) {
      // Реплика человека — в ленту веба после успешного хода, вместе с отметкой
      // хвоста. Упавший или не начатый ход отметку не двигает, и следующий ход
      // подаст эти реплики снова — тогда их и запишет, без задвоения в ленте.
      if (tail.text.trim()) {
        await this.chat.saveChannelRow(owner, assistantId, 'human', tail.text, 'telegram')
          .catch((e: any) => this.logger.warn(`реплика лички не записана в ленту (config ${i.cfg.id}): ${e?.message}`));
      }
      await this.moveTailMark(i.cfg, tail.lastId);
      await this.recordWorkspaceSent(i.cfg, handoff.sessionId, sentMarks);
      if (brief) {
        await this.markBriefDelivered(i.cfg)
          .catch((e: any) => this.logger.warn(`отметка «подано» лички не записана (config ${i.cfg.id}): ${e?.message}`));
      }
    }
    return this.output(r, { assistantId });
  }

  private async groupTurn(i: TgRelayTurnInput, lang: string): Promise<TgRelayTurnOutput> {
    const owner = i.cfg.owner_user_id;
    const persona = await this.router.relayPersona(i.cfg);
    // Ключ — и папка хода (fs_key в linkeonRelayFields ниже) — от прав хода.
    const relaySid = groupRelaySessionKey(String(i.cfg.id), String(i.cfg.tg_chat_id), persona.ref, lang, i.personal);
    const mark = await this.readTailMark(i.cfg);
    const [profile, tail, history] = await Promise.all([
      this.router.ownerProfileForTurn(i.cfg),
      this.router.pendingTail(i.cfg, { names: true, afterId: mark }),
      this.router.relayColdHistory(i.cfg, { upToId: mark }),
    ]);
    const missed = await this.readMissed(i.cfg, relaySid, mark);
    const wsSent = await this.readWorkspaceSent(i.cfg, relaySid);
    const { files, skipped, sentMarks } = await readRelayFiles(i.attachments, i.workspace, wsSent);
    // Taler ID — ходу с личным (спека, раздел 3): владелец один в группе тоже.
    const talerid = i.personal ? await this.chat.taleridAgentFields(owner) : null;
    const own = i.personal ? await this.ownerContext(owner) : { tz: null, calendar: false };
    // Группа не ждёт веб-хода — токены выпускаются сразу. provider не передаём:
    // проверки согласия здесь нет, runChannelTurn выберет модель сам.
    const r = await this.chat.runChannelTurn({
      userId: owner,
      relaySid,
      systemPrompt: buildGroupSystemPrompt({ persona: persona.systemPrompt, lang, custom: !!i.cfg.custom_agent_id }),
      history,
      message: buildGroupTurnMessage({
        ownerFirstName: i.ownerFirstName, nowIso: new Date().toISOString(), profile, tail: tail.text, personal: i.personal,
        filesNote: skippedFilesNote(skipped), missed: missed?.text,
        localTime: own.tz ? userTimeBlock(own.tz) : '', calendar: own.calendar,
      }),
      files,
      products: this.productsFields(i, lang, !!i.cfg.custom_agent_id),
      linkeon: linkeonRelayFields(owner, relaySid, this.linkeonOpts(i)),
      talerid,
      onTool: i.onTool,
      billingContext: 'tg',
      alertAssistantId: persona.ref,
    });
    if (!r.failed) {
      await this.moveTailMark(i.cfg, tail.lastId);
      // Пропущенное не прочиталось — отметку сессии не двигаем: подаст следующий ход.
      if (missed) await this.moveSeenMark(i.cfg, relaySid, tail.lastId ?? missed.lastId);
      await this.recordWorkspaceSent(i.cfg, relaySid, sentMarks);
    }
    return this.output(r, null);
  }

  /** Для хода владельца: его пояс (null — не знаем, чужое время хуже никакого) и включён ли календарь в Telegram. */
  private async ownerContext(owner: string): Promise<{ tz: string | null; calendar: boolean }> {
    const [zone, mode] = await Promise.all([this.timezones?.forUser(owner), this.settings.calendarMode()]);
    return { tz: zone?.known ? zone.tz : null, calendar: mode === 'on' };
  }

  /**
   * Напоминания, пришедшие с прошлого хода: сессия релея их не видела, и на «сделал» ассистент
   * не понял бы, о чём речь. Название — текст человека, поэтому без скобок и переводов строк.
   */
  private async remindedNote(cfg: TgBotConfigRow, mark: string | null, tz: string | null): Promise<string> {
    try {
      return (await this.router.remindersSince(cfg, mark)).map(({ text, at }) => {
        const [, mo, d, time] = tz ? /^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d)/.exec(instantToLocal(at, tz))! : [];
        return `[Бот прислал напоминание${time ? ` ${d}.${mo} в ${time}` : ''}: ${text.replace(/[\[\]\s]+/g, ' ').trim()}]`;
      }).join('\n');
    } catch (e: any) {
      this.logger.warn(`напоминания не прочитаны (config ${cfg.id}), ход без них: ${e?.message}`);
      return '';
    }
  }

  /** Напоминание ушло в личку: в историю бота (её увидит следующий ход) и в ленту веба — разговор один. */
  async recordReminder(cfg: TgBotConfigRow, text: string): Promise<void> {
    await this.router.persistReminder(cfg, text);
    await this.chat.saveChannelRow(cfg.owner_user_id, await this.router.privateAssistantId(cfg), 'ai', text, 'telegram');
  }

  private output(r: ChannelTurnResult, conversation: { assistantId: string } | null): TgRelayTurnOutput {
    return {
      text: r.text, failed: r.failed, failReason: r.failReason, tokens: r.tokens, usd: r.usd,
      files: r.files, videoJobIds: r.videoJobIds ?? [], conversation,
    };
  }

  /** Сбой чтения — ход без отметки: граница хвоста прежняя (после ответа бота), а не отказ. */
  private async readTailMark(cfg: TgBotConfigRow): Promise<string | null> {
    try {
      return (await this.settings.getJson<{ lastId: string }>(tailKey(String(cfg.id))))?.lastId ?? null;
    } catch (e: any) {
      this.logger.warn(`отметка хвоста не прочитана (config ${cfg.id}), ход без неё: ${e?.message}`);
      return null;
    }
  }

  /**
   * Что прошло мимо сессии relaySid с её прошлого хода. Отметки нет — первый ход
   * сессии, всё прошлое в history (групповых сессий старше отметки нет: она
   * появилась вместе с нынешним ключом сессии); отметка равна отметке хвоста — последней
   * отвечала она же. Сбой чтения — null: ход идёт без блока.
   */
  private async readMissed(
    cfg: TgBotConfigRow, relaySid: string, tailMark: string | null,
  ): Promise<{ text: string; lastId: string | null } | null> {
    try {
      const seen = (await this.settings.getJson<{ lastId: string }>(seenKey(relaySid)))?.lastId;
      if (!seen || seen === tailMark) return { text: '', lastId: null };
      return await this.router.relayMissed(cfg, { afterId: seen, upToId: tailMark });
    } catch (e: any) {
      this.logger.warn(`пропущенное сессией не прочитано (config ${cfg.id}), ход без него: ${e?.message}`);
      return null;
    }
  }

  private async moveSeenMark(cfg: TgBotConfigRow, relaySid: string, lastId: string | null): Promise<void> {
    if (!lastId) return;
    await this.settings.setJson(seenKey(relaySid), { lastId })
      .catch((e: any) => this.logger.warn(`отметка сессии группы не записана (config ${cfg.id}): ${e?.message}`));
  }

  /**
   * Файлы папки, которые сессия relaySid уже получила. Сбой чтения — null:
   * ход шлёт только свои вложения, папку — нет (readRelayFiles).
   */
  private async readWorkspaceSent(cfg: TgBotConfigRow, relaySid: string): Promise<Set<string> | null> {
    try {
      return new Set(sentList(await this.settings.getJson(wsKey(relaySid))));
    } catch (e: any) {
      this.logger.warn(`отметка файлов папки не прочитана (config ${cfg.id}), ход только со своими вложениями: ${e?.message}`);
      return null;
    }
  }

  /**
   * После успешного хода — отправленные файлы в отметку сессии, ушедшей в ход.
   * Отметка читается заново: у лички ключ мог смениться последней проверкой
   * согласия после чтения перед ходом. Сбой — в журнал: следующий ход пришлёт
   * эти файлы ещё раз, это лучше, чем потерять файл.
   */
  private async recordWorkspaceSent(cfg: TgBotConfigRow, relaySid: string, marks: string[]): Promise<void> {
    if (!marks.length) return;
    try {
      const fresh = new Set(marks);
      const prev = sentList(await this.settings.getJson(wsKey(relaySid))).filter((m) => !fresh.has(m));
      await this.settings.setJson(wsKey(relaySid), { sent: [...prev, ...marks].slice(-WS_SENT_MAX) });
    } catch (e: any) {
      this.logger.warn(`отметка файлов папки не записана (config ${cfg.id}): ${e?.message}`);
    }
  }

  /** Только после успешного хода и только при новых репликах. Сбой записи хода не роняет. */
  private async moveTailMark(cfg: TgBotConfigRow, lastId: string | null): Promise<void> {
    if (!lastId) return;
    await this.settings.setJson(tailKey(String(cfg.id)), { lastId })
      .catch((e: any) => this.logger.warn(`отметка хвоста не записана (config ${cfg.id}): ${e?.message}`));
  }

  /**
   * Разово: переписка лички за 30 дней — в ленту веба ассистента, выбранного
   * сейчас (решение владельца 25.12: перенести и подать ассистенту). Граница —
   * последний ответ бота, по id: реплики после него — хвост текущего хода, их
   * запишет сам ход. Не по времени: node-pg отдаёт timestamptz JS-датой с
   * миллисекундами, а в базе микросекунды — «created_at <= граница» отсекал
   * сам граничный ответ (tg-relay-turn.legacy.integration.spec.ts). id
   * согласуется и с отметкой хвоста (тоже id tg_bot_messages). Ключ
   * занимается ДО вставки (claim) — повторный ход второй раз не перенесёт;
   * сбой между claim и вставкой оставит пустой перенос — честно хуже, но без
   * задвоения. Отметка migrating после падения процесса остаётся навсегда —
   * принято: перенос не повторяется.
   */
  private async migrateLegacyPrivate(cfg: TgBotConfigRow, assistantId: string): Promise<void> {
    const key = legacyKey(String(cfg.id));
    try {
      if (!(await this.settings.claim(key, { state: 'migrating' }))) return;
    } catch (e: any) {
      this.logger.warn(`перенос лички config ${cfg.id} не начат: ${e?.message}`);
      return;
    }
    try {
      const b = await this.pg.query(
        `SELECT max(id)::text AS until_id FROM tg_bot_messages WHERE config_id = $1 AND role = 'assistant'`,
        [cfg.id],
      );
      const untilId: string | null = b.rows[0]?.until_id ?? null;
      let rows = 0;
      if (untilId) {
        const agentNum = /^\d+$/.test(assistantId) ? parseInt(assistantId, 10) : null;
        const r = await this.pg.query(
          `INSERT INTO custom_chat_history (session_id, sender_type, agent, content, message_type, tokens_used, channel, created_at)
           SELECT $1, CASE WHEN m.role = 'user' THEN 'human' ELSE 'ai' END, $2, m.content, 'text',
                  COALESCE(m.tokens_charged, 0), 'telegram', m.created_at
             FROM tg_bot_messages m
            WHERE m.config_id = $3 AND m.role IN ('user', 'assistant')
              AND m.created_at > now() - interval '30 days'
              AND EXISTS (SELECT 1 FROM user_id u WHERE u.internal_id = $4 AND u.state = 'active')
              AND m.id <= $5::bigint
            ORDER BY m.created_at`,
          [`${cfg.owner_user_id}_${assistantId}`, agentNum, cfg.id, cfg.owner_user_id, untilId],
        );
        rows = r.rowCount ?? 0;
      }
      await this.settings.setJson(key, { state: 'done', assistantId, untilId, rows, briefPending: rows > 0 });
      this.logger.log(`личка config ${cfg.id}: перенесено в ленту веба ${rows} строк`);
    } catch (e: any) {
      this.logger.warn(`перенос лички config ${cfg.id} не удался: ${e?.message}`);
      await this.settings
        .setJson(key, { state: 'failed', error: String(e?.message ?? e).slice(0, 200), briefPending: false })
        .catch(() => { /* база недоступна — отметка migrating остаётся, перенос не повторяется */ });
    }
  }

  /** Блок «до объединения» — один раз, в первом общем ходе после переноса. Сбой чтения — ход без блока. */
  private async legacyBrief(cfg: TgBotConfigRow): Promise<string> {
    try {
      const st = await this.settings.getJson<any>(legacyKey(String(cfg.id)));
      if (!st?.briefPending || !st.untilId) return '';
      const r = await this.pg.query(
        `SELECT role, content FROM tg_bot_messages
          WHERE config_id = $1 AND role IN ('user', 'assistant')
            AND created_at > now() - interval '30 days' AND id <= $2::bigint
          ORDER BY created_at`,
        [cfg.id, String(st.untilId)],
      );
      let text = r.rows.map((m: any) => `${m.role === 'user' ? 'Человек' : 'Ты'}: ${m.content}`).join('\n\n');
      if (!text) return '';
      if (text.length > LEGACY_BRIEF_MAX) text = `…\n${text.slice(-LEGACY_BRIEF_MAX)}`;
      return (
        'Что человек писал вам в Telegram до объединения разговоров (личка с ботом, последние 30 дней). ' +
        'Это уже было — учитывай как контекст, отдельно на это не отвечай:\n' + text
      );
    } catch (e: any) {
      this.logger.warn(`блок «до объединения» не прочитан (config ${cfg.id}), ход без него: ${e?.message}`);
      return '';
    }
  }

  private async markBriefDelivered(cfg: TgBotConfigRow): Promise<void> {
    const key = legacyKey(String(cfg.id));
    const st = (await this.settings.getJson<any>(key)) ?? {};
    await this.settings.setJson(key, { ...st, briefPending: false, briefAt: new Date().toISOString() });
  }
}
