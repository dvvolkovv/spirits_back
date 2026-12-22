import {
  Injectable, Logger, BadRequestException, ConflictException, NotFoundException, OnModuleInit, Optional,
} from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { neutralizeAtMentions, stripWordJoiner } from '../common/agent-guards';
import { z } from 'zod';
import { PgService } from '../common/services/pg.service';
import {
  SupportTicketRow, SupportMessageRow, PostUserMessageDto, LIMITS, SenderType, SUPPORT_MODEL,
} from './support.dto';
import { supportReplyText } from './support-reply-text';
import { firstResponseDueAt, slaFilterSql, SlaFilter } from './support-sla';
import { TelegramNotifierService } from './telegram-notifier.service';
import { sendTelegramAlert, telegramConfigured } from '../common/telegram-alert';
import { clip, escapeHtml } from '../problem-report/problem-format';
import { VideoService } from '../video/video.service';
import { CreateVideoJobDto, isVeoModel } from '../video/video.dto';
import { jobCostRefunded } from '../video/job-refund';
import { MailService } from '../common/services/mail.service';
import { LanguageService } from '../common/services/language.service';
import { buildOwnerReplyEmail } from './support-mail';
import { linksRule, platformSections } from '../chat/platform-guide';
import { executeLinkeonHelp, linkeonHelpTool, LINKEON_HELP_TOOL_NAME } from '../platform-kb/linkeon-help';
import { labelsFor } from '../platform-kb/labels';
import type { KbClient } from '../platform-kb/kb.types';
import { EventsService } from '../events/events.service';
import { mskStamp, readRelayIncident, RelayIncident } from '../monitoring/relay-incident';

/**
 * K3: отказ записать ответ поддержки — аккаунт владельца тикета не active
 * (удалён или заблокирован). По этому тексту alert-bot отличает отказ от сбоя
 * и отвечает в Telegram причиной, а не уводит черновик в retry.
 */
export const TICKET_OWNER_INACTIVE = 'ticket owner account is not active';

export class TicketPrefixAmbiguousError extends Error {
  override readonly name = 'TicketPrefixAmbiguousError';

  constructor(readonly prefix: string) {
    super('ticket prefix is ambiguous');
  }
}

/**
 * Сообщение о начислении в переписке тикета: «Начислено 1 токен», «6 444
 * токена», «41 000 токенов». До 16.11.2026 после любого числа стояло
 * «токенов».
 *
 * Форму выбирает Intl.PluralRules, как в limits.service.ts: 21 — `one`,
 * 11–14 — `many`. `other` сведён к «токенов»: Node со small-icu отдаёт его
 * для русского вместо `few`/`many`, и текст остаётся прежним, а не ломается.
 */
const TOKEN_FORMS: Record<string, string> = {
  one: 'токен',
  few: 'токена',
  many: 'токенов',
  other: 'токенов',
};
const RU_PLURALS = new Intl.PluralRules('ru-RU');

function refundNotice(amount: number, balance: number): string {
  const word = TOKEN_FORMS[RU_PLURALS.select(amount)] ?? TOKEN_FORMS.many;
  return `💳 Начислено ${amount.toLocaleString('ru-RU')} ${word}. Новый баланс: ${balance.toLocaleString('ru-RU')}.`;
}

/**
 * Что на самом деле проверяет проба: 15.12.2026 поддержка прочла
 * «anthropic: healthy» как «ассистенты работают», хотя проба смотрит только
 * Claude на нашем сервере, а чаты ассистентов сутки шли через запасную модель
 * (бэклог b845f01a). Чаты — отдельной строкой, assistantsIncidentLine.
 */
const SERVICE_LABELS: Record<string, string> = {
  anthropic: 'anthropic (Claude на нашем сервере — Маша и служебные вызовы, не чаты ассистентов)',
};

/**
 * Строка об ассистентах чатов для СТАТУСА СЕРВИСОВ. undefined — журнал аварий
 * не читали или он не прочитался: тогда строки нет, а не «сбоев не было».
 */
function assistantsIncidentLine(incident: RelayIncident | null | undefined): string | null {
  if (incident === undefined) return null;
  if (incident === null) return '✓ ассистенты в чатах: отвечает основная модель, сбоев за неделю не было';
  if (incident.active) {
    const since = incident.since ? `с ${mskStamp(incident.since)}` : 'сейчас';
    return `✗ ассистенты в чатах: сбой ${since} — основная модель недоступна, отвечает запасная, ответы медленнее обычного`;
  }
  const since = incident.since ? `с ${mskStamp(incident.since)} ` : '';
  return `⚠ ассистенты в чатах: последний сбой ${since}по ${mskStamp(incident.endedAt!)} — отвечала запасная модель, ответы шли медленнее обычного; сейчас работает основная`;
}

@Injectable()
export class SupportService implements OnModuleInit {
  private readonly logger = new Logger(SupportService.name);

  constructor(
    private readonly pg: PgService,
    @Optional() private readonly telegram?: TelegramNotifierService,
    @Optional() private readonly video?: VideoService,
    @Optional() private readonly mail?: MailService,
    // Статистика вызовов справки (как у products-mcp.controller.ts) — не
    // критична для работы поддержки, поэтому @Optional, а не жёсткая
    // зависимость.
    @Optional() private readonly events?: EventsService,
  ) {}

  async onModuleInit() {
    const client = await this.pg.getClient();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('support_migrations'))");
      for (const name of ['001_support.sql', '002_support_sla.sql']) {
        const candidates = [
          path.join(__dirname, 'migrations', name),
          path.join(__dirname, '..', '..', 'src', 'support', 'migrations', name),
        ];
        const p = candidates.find((candidate) => fs.existsSync(candidate));
        if (!p) throw new Error(`support migration ${name} not found`);
        await client.query(fs.readFileSync(p, 'utf8'));
        this.logger.log(`support migration ${name} applied from ${p}`);
      }
      await client.query('COMMIT');
    } catch (e: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      this.logger.error(`support migration failed: ${e.message}`);
      throw e;
    } finally {
      client.release();
    }
  }

  // -------------------- Ticket lifecycle --------------------

  /**
   * Task 17A: для удалённого/неактивного аккаунта новые tickets и сообщения
   * не создаются (прецедент — tg-config.service.ts assertActiveAccount).
   * Гейт стоит до записи в точках создания тикета и пользовательского
   * сообщения; claim_version-логика draft'ов не затрагивается.
   */
  private async assertAccountActive(userId: string): Promise<void> {
    const active = await this.pg.query(
      `SELECT 1 FROM user_id WHERE internal_id = $1 AND state = 'active'`,
      [userId],
    );
    if ((active.rowCount ?? active.rows?.length ?? 0) === 0) {
      throw new BadRequestException('account is not active');
    }
  }

  async getOrCreateActiveTicket(userId: string): Promise<SupportTicketRow> {
    await this.assertAccountActive(userId);
    const existing = await this.pg.query(
      `SELECT * FROM support_tickets
       WHERE user_id = $1 AND status IN ('ai_handling','escalated','owner_handling')
       ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    if (existing.rows[0]) return existing.rows[0] as SupportTicketRow;

    const ins = await this.pg.query(
      `INSERT INTO support_tickets (user_id, status) VALUES ($1, 'ai_handling') RETURNING *`,
      [userId],
    );
    return ins.rows[0] as SupportTicketRow;
  }

  /**
   * Returns the most recent ticket of the user (any status), or creates a fresh one if none exist.
   * Use this for displaying support chat — keeps closed tickets visible until user sends a new message.
   *
   * Prefers tickets that have at least one user-visible message — empty active tickets (created
   * speculatively by old code) shouldn't hide a previously-resolved ticket with real conversation.
   */
  async getLatestOrCreateTicket(userId: string): Promise<SupportTicketRow> {
    // Task 17A: метод умеет СОЗДАВАТЬ тикет — для удалённого аккаунта нельзя.
    await this.assertAccountActive(userId);
    const withMessages = await this.pg.query(
      `SELECT t.* FROM support_tickets t
       WHERE t.user_id = $1
         AND EXISTS (
           SELECT 1 FROM support_messages m
           WHERE m.ticket_id = t.id AND m.visible_to_user = true
         )
       ORDER BY t.created_at DESC
       LIMIT 1`,
      [userId],
    );
    if (withMessages.rows[0]) return withMessages.rows[0] as SupportTicketRow;

    const latest = await this.pg.query(
      `SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    if (latest.rows[0]) return latest.rows[0] as SupportTicketRow;

    const ins = await this.pg.query(
      `INSERT INTO support_tickets (user_id, status) VALUES ($1, 'ai_handling') RETURNING *`,
      [userId],
    );
    return ins.rows[0] as SupportTicketRow;
  }

  /**
   * Returns user's last `limit` tickets (any status) in chronological order (oldest → newest),
   * each with its visible-to-user messages embedded. Used for rendering full support history.
   */
  async listUserTicketsWithMessages(userId: string, limit = 10): Promise<any[]> {
    const t = await this.pg.query(
      `SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, Math.min(Math.max(limit, 1), 20)],
    );
    if (t.rows.length === 0) return [];

    const ids = t.rows.map((r: any) => r.id);
    const m = await this.pg.query(
      `SELECT * FROM support_messages
       WHERE ticket_id = ANY($1::uuid[]) AND visible_to_user = true
       ORDER BY created_at ASC`,
      [ids],
    );
    const byTicket = new Map<string, any[]>();
    for (const row of m.rows) {
      if (!byTicket.has(row.ticket_id)) byTicket.set(row.ticket_id, []);
      byTicket.get(row.ticket_id)!.push({
        id: row.id,
        senderType: row.sender_type,
        content: row.content,
        createdAt: row.created_at,
      });
    }

    const out = t.rows.map((row: any) => ({
      id: row.id,
      status: row.status,
      urgency: row.urgency,
      topic: row.topic,
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at,
      messages: byTicket.get(row.id) || [],
    })).filter((tk: any) => tk.messages.length > 0); // hide empty placeholder tickets
    out.reverse();
    return out;
  }

  async listMessages(
    userId: string, ticketId: string, includeInternal = false,
  ): Promise<SupportMessageRow[]> {
    const t = await this.pg.query(`SELECT user_id FROM support_tickets WHERE id = $1`, [ticketId]);
    if (!t.rows[0]) throw new NotFoundException('ticket not found');
    if (!includeInternal && t.rows[0].user_id !== userId) {
      throw new BadRequestException('not your ticket');
    }
    const visClause = includeInternal ? '' : 'AND visible_to_user = true';
    const res = await this.pg.query(
      `SELECT * FROM support_messages
       WHERE ticket_id = $1 ${visClause}
       ORDER BY created_at ASC LIMIT 500`,
      [ticketId],
    );
    return res.rows as SupportMessageRow[];
  }

  // -------------------- User → AI flow --------------------

  async postUserMessage(
    userId: string, dto: PostUserMessageDto, opts: { storeBuild?: boolean } = {},
  ): Promise<{ ticketId: string }> {
    // Task 17A: гейт до любых записей (и до AI-ответа — это платный LLM-вызов
    // для аккаунта, которого нет).
    await this.assertAccountActive(userId);
    const content = (dto.content || '').trim();
    if (!content) throw new BadRequestException('content required');
    if (content.length > LIMITS.MESSAGE_MAX) {
      throw new BadRequestException(`message too long (max ${LIMITS.MESSAGE_MAX})`);
    }

    // Rate limit
    const rate = await this.pg.query(
      `SELECT count(*)::int AS n FROM support_messages m
       JOIN support_tickets t ON t.id = m.ticket_id
       WHERE t.user_id = $1 AND m.sender_type = 'user'
         AND m.created_at > now() - interval '10 minutes'`,
      [userId],
    );
    if ((rate.rows[0]?.n ?? 0) >= LIMITS.RATE_MESSAGES_PER_10MIN) {
      throw new BadRequestException('too many messages, try again in a few minutes');
    }

    const ticket = await this.getOrCreateActiveTicket(userId);

    await this.pg.query(
      `INSERT INTO support_messages (ticket_id, sender_type, sender_id, content)
       VALUES ($1, 'user', $2, $3)`,
      [ticket.id, userId, content],
    );
    await this.pg.query(
      `UPDATE support_tickets SET last_message_at = now(), updated_at = now() WHERE id = $1`,
      [ticket.id],
    );

    // Если по этому тикету есть задача бэклога в статусе «ожидание» (ждали ответ
    // клиента) — клиент ответил, возвращаем задачу в работу. Fire-and-forget.
    this.pg.query(
      `UPDATE backlog_items SET status = 'in_progress', updated_at = now()
        WHERE from_ticket_id = $1 AND status = 'waiting'`,
      [ticket.id],
    ).then((r) => {
      if (r.rowCount) this.logger.log(`backlog: ${r.rowCount} waiting task(s) → in_progress (ticket ${ticket.id} reply)`);
    }).catch((e) => this.logger.warn(`backlog waiting→in_progress failed: ${e.message}`));

    // Generate AI response only if ticket is still AI-handled.
    if (ticket.status === 'ai_handling') {
      this.generateAiResponse(ticket.id, userId, opts).catch((e) =>
        this.logger.error(`AI response failed for ticket ${ticket.id}: ${e.message}`),
      );
    }

    // Notify owner if the ticket is already human-handled so the message doesn't sit unseen.
    if (ticket.status === 'escalated' || ticket.status === 'owner_handling') {
      this.notifyOwnerOfUserReply(ticket.id, userId, content, ticket.status).catch(() => {});
    }

    return { ticketId: ticket.id };
  }

  private async notifyOwnerOfUserReply(
    ticketId: string, userId: string, text: string, status: string,
  ): Promise<void> {
    if (!this.telegram) return;
    // Debounce: if we've already pushed a user-reply ping in the last 30s for this ticket, skip.
    const recent = await this.pg.query(
      `SELECT 1 FROM support_events
       WHERE ticket_id = $1 AND action = 'user_reply_ping'
         AND created_at > now() - interval '30 seconds'
       LIMIT 1`,
      [ticketId],
    );
    if (recent.rows.length > 0) return;

    const p = await this.pg.query(
      `SELECT profile_data->>'name' AS name FROM ai_profiles_consolidated WHERE user_id = $1`,
      [userId],
    );
    const name = p.rows[0]?.name || this.maskPhone(userId);
    await this.telegram.notifyUserReply({ ticketId, userName: name, userText: text, ticketStatus: status });
    // Если выделенный support-чат не настроен (TELEGRAM_SUPPORT_CHAT_ID пуст),
    // дублируем в мониторинговый @linkeon_alert_bot (чат «Поддержка linkeon») —
    // чтобы сообщение, ждущее живого оператора, не осталось незамеченным.
    if (!process.env.TELEGRAM_SUPPORT_CHAT_ID && telegramConfigured()) {
      const link = `${process.env.ADMIN_ORIGIN || 'https://my.linkeon.io'}/admin`;
      // Экранируем: `<` или `&` в ответе пользователя заставили бы Telegram отвергнуть сообщение.
      // Без превью: Telegram не ходит по ссылке из ответа пользователя.
      await sendTelegramAlert(
        `🆘 <b>Поддержка: сообщение ждёт оператора</b>\n` +
        `Клиент: ${escapeHtml(name)}\nТикет: <code>${ticketId}</code> (${status})\n` +
        `«${escapeHtml(clip(text, 300))}»\n\nОткрыть: ${link}`,
        { disable_web_page_preview: true },
      ).catch(() => {});
    }
    await this.pg.query(
      `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
       VALUES ($1, 'system', NULL, 'user_reply_ping', $2::jsonb)`,
      [ticketId, JSON.stringify({ preview: clip(text, 200) })],
    );
  }

  private maskPhone(userId: string): string {
    const d = String(userId).replace(/\D/g, '');
    if (d.length < 6) return 'Пользователь';
    return `+${d.slice(0, 1)} *** *** ${d.slice(-2)}`;
  }

  // -------------------- AI response (tool-loop) --------------------

  private async generateAiResponse(
    ticketId: string, userId: string, opts: { storeBuild?: boolean } = {},
  ): Promise<void> {
    const history = await this.listMessages(userId, ticketId, true);
    const profile = await this.getUserContextData(userId);
    const health = await this.getServiceHealth();

    const systemPrompt = this.buildSystemPrompt(profile, health, opts);

    const conversation = history
      .filter((m) => m.sender_type === 'user' || m.sender_type === 'ai' || m.sender_type === 'owner')
      .map((m) => ({
        role: m.sender_type === 'user' ? 'user' : 'assistant',
        content: m.content,
      }));

    if (conversation.length === 0 || conversation[conversation.length - 1].role !== 'user') {
      // nothing to respond to
      return;
    }

    // Свернём conversation в plain-text prompt: Agent SDK не принимает messages-array
    // напрямую. История prior turns + последняя реплика пользователя.
    const lastUser = conversation[conversation.length - 1].content;
    const priorTurns = conversation.slice(0, -1)
      .map((t) => `${t.role.toUpperCase()}: ${t.content}`)
      .join('\n\n');
    const prompt = priorTurns ? `${priorTurns}\n\nUSER: ${lastUser}` : `USER: ${lastUser}`;

    const lang = LanguageService.normalize(profile?.language);
    const mcp = this.buildSupportMcp(ticketId, userId, { lang, client: opts.storeBuild ? 'store' : 'web' });
    const assistantMessages: any[][] = [];
    let escalated = false;
    const toolInvocations: any[] = [];

    try {
      for await (const event of query({
        // Обезвреживаем @-упоминания в тексте тикета (недоверенный ввод) и в
        // системном промпте: `@/…/.env` иначе инлайнится в промпт мимо tools.
        // Промпт начинается с метки роли ("USER:"/"ASSISTANT:"), а не с сырого
        // ввода, поэтому ведущий `/` как slash-команда здесь не грозит.
        prompt: neutralizeAtMentions(prompt),
        options: {
          model: SUPPORT_MODEL,
          systemPrompt: neutralizeAtMentions(systemPrompt),
          mcpServers: { 'support-tools': mcp },
          // Безопасность (25.09.2026). Тикет-агенту нужны ТОЛЬКО MCP-тулы
          // support-tools (get_user_context, refund_tokens, escalate…), но не
          // встроенные Bash/Read/Write. Раньше стоял bypassPermissions без
          // tools: SDK при этом отдаёт модели весь набор Claude Code, и текст
          // пользователя из тикета мог довести её до чтения ~/spirits_back/.env
          // (процесс API идёт под владельцем этого файла).
          //   • `tools: []` убирает ВСТРОЕННЫЕ тулы, при этом MCP-тулы остаются
          //     (проверено пробой: INIT_TOOLS = ['mcp__support-tools__…'], Bash
          //     отсутствует, хендлеры вызываются).
          //   • bypassPermissions заменён на `dontAsk` + точечный allowedTools по
          //     имени сервера: без интерактивного одобрения в -p всё, что не в
          //     списке, отклоняется (проверено: при dontAsk без allowedTools
          //     даже MCP-тул не выполняется). Так, даже если кто-то по ошибке
          //     вернёт встроенный тул в `tools`, выполнить его не дадут —
          //     bypassPermissions такой страховки не давал.
          tools: [],
          permissionMode: 'dontAsk',
          allowedTools: ['mcp__support-tools'],
          cwd: os.tmpdir(),
          settingSources: [],
          maxTurns: LIMITS.AI_MAX_TURNS,
        } as any,
      })) {
        if (event.type === 'assistant') {
          const content = ((event as any).message?.content || []) as any[];
          assistantMessages.push(content);
          for (const block of content) {
            if (block.type === 'tool_use') {
              // Сохраняем имя без mcp__ префикса для удобства чтения в БД.
              const name = String(block.name || '').replace(/^mcp__[^_]+__/, '');
              toolInvocations.push({ name, input: block.input });
              if (name === 'escalate_to_owner') escalated = true;
            }
          }
        }
      }
    } catch (e: any) {
      this.logger.error(`support OAuth error: ${e.message}`);
      await this.insertMessage(ticketId, 'ai', null,
        'Извините, у меня сейчас временные проблемы со связью. Попробуйте переформулировать или напишите ещё раз через минуту — если не получится, я передам команде.',
        { error: e.message });
      return;
    }

    // Снимаем U+2060 из ответа модели, чтобы joiner не доехал до пользователя.
    let finalText = stripWordJoiner(supportReplyText(assistantMessages)).trim();
    if (!finalText) {
      finalText = escalated
        ? 'Передал вопрос команде. С вами свяжутся отсюда в этом же чате, как только разберутся.'
        : 'Извините, мне нужно больше информации, чтобы помочь. Опишите подробнее, пожалуйста.';
    }

    await this.insertMessage(ticketId, 'ai', null, finalText, { tools: toolInvocations });
  }

  // MCP-сервер для tool-loop: 1:1 порт SUPPORT_TOOLS на zod-схемы Agent SDK.
  // Handlers закрывают замыкания на ticketId/userId, дальше делегируют в
  // существующий executeTool — тот ничего не знает про MCP, остаётся как был.
  private buildSupportMcp(ticketId: string, userId: string, help: { lang: string; client: KbClient } = { lang: 'ru', client: 'web' }): any {
    return createSdkMcpServer({ name: 'support-tools', tools: this.supportToolDefs(ticketId, userId, help) });
  }

  /** Определения инструментов поддержки — отдельно от сервера, чтобы их можно было проверить тестом. */
  private supportToolDefs(ticketId: string, userId: string, help: { lang: string; client: KbClient } = { lang: 'ru', client: 'web' }): any[] {
    const dispatch = async (name: string, args: any) => {
      const result = await this.executeTool(ticketId, userId, name, args || {});
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    };
    return [
      tool(
        'get_user_context',
        'Fetch current user context: token balance, isAdmin flag, email, preferred agent, profile name, account age, and memory reset points per assistant (context_resets: set by «Fresh start» / «Clear chat»; the assistant does not remember the conversation before its point).',
        {},
        async (a: any) => dispatch('get_user_context', a),
      ),
      tool(
        'get_recent_jobs',
        "List the user's most recent image/video generation jobs (last 10). Useful if they complain about a generation that failed, was slow, or returned wrong result.",
        { kind: z.enum(['video', 'image', 'all']).optional() },
        async (a: any) => dispatch('get_recent_jobs', a),
      ),
      tool(
        'check_service_health',
        'Return current status of platform services (backend, database, LLM, video, payments). Call this when the user reports something is broken or you need to verify availability before answering.',
        {},
        async (a: any) => dispatch('check_service_health', a),
      ),
      tool(
        'refund_tokens',
        'Credit tokens back to the user when there is a clear, verifiable reason (failed job tied to upstream issue, confirmed double-charge, service was down at charge time). DO NOT use just because user wants more tokens or is unhappy with quality. Hard limits: ≤10k per call, ≤20k per ticket, ≤30k per user/day — exceeding fails the call, then escalate.',
        {
          amount: z.number().int(),
          reason: z.string(),
          reference: z.string().optional(),
        },
        async (a: any) => dispatch('refund_tokens', a),
      ),
      tool(
        'rerun_failed_job',
        'Re-queue a failed video-generation job: refunds tokens + queues identical new job. Verify failure tied to upstream issue first. Supported: Veo jobs (text2video, image2video). Old Kling jobs (model kling-*, modes extend/lipsync) cannot be rerun — Kling is retired; refund and tell the user to create the video again.',
        { job_id: z.string() },
        async (a: any) => dispatch('rerun_failed_job', a),
      ),
      tool(
        'escalate_to_owner',
        'Flag the ticket for a human owner to pick up. Use when: user explicitly asks for a human, you cannot solve the issue with available tools, you detect a payment/refund dispute, refund_tokens failed due to limits, or you have asked clarifying questions 3+ times without progress.',
        {
          reason: z.string(),
          urgency: z.enum(['low', 'normal', 'high', 'critical']).optional(),
          summary: z.string(),
        },
        async (a: any) => dispatch('escalate_to_owner', a),
      ),
      // Справка о платформе (platform-kb): та же сборка статей, что у ассистентов.
      // Язык и клиент — из профиля и заголовка запроса, не из аргументов модели.
      tool(
        LINKEON_HELP_TOOL_NAME,
        linkeonHelpTool(help.client).description,
        { topics: z.array(z.string()).min(1).max(3) },
        async (a: any) => {
          const result = executeLinkeonHelp(a, help);
          // Та же статистика, что у точки продуктов (mcp/products-mcp.controller.ts):
          // о чём спрашивают через справку, независимо от канала её вызова.
          this.events?.track('linkeon_help_call', {
            userId,
            props: {
              channel: 'support',
              client: help.client,
              lang: help.lang,
              scope: 'full',
              agent: 'support',
              topics: result.articles.map((x: any) => x.id),
              index: !!result.index,
            },
          });
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        },
      ),
    ];
  }

  private buildSystemPrompt(
    profile: any,
    health?: { services: any[]; assistants_incident?: RelayIncident | null },
    opts: { storeBuild?: boolean } = {},
  ): string {
    const lang = LanguageService.normalize(profile?.language);
    const healthSummary = (() => {
      const incident = assistantsIncidentLine(health?.assistants_incident);
      if (!health?.services?.length) return incident ?? 'нет данных (мониторинг не запускался)';
      const lines = health.services
        .map((s) => {
          const badge = s.status === 'healthy' ? '✓' : s.status === 'degraded' ? '⚠' : s.status === 'down' ? '✗' : '?';
          const lat = s.latency_ms != null ? ` ${s.latency_ms}мс` : '';
          const err = s.last_error ? ` — ${String(s.last_error).slice(0, 80)}` : '';
          return `${badge} ${SERVICE_LABELS[s.service] ?? s.service}: ${s.status}${lat}${err}`;
        });
      if (incident) lines.push(incident);
      return lines.join('\n');
    })();

    // Кнопки поддержки — подписями на языке пользователя: статьи linkeon_help
    // рендерятся теми же labelsFor(lang), и запрет должен называть кнопку
    // теми словами, что модель увидит в статье («Contact support», а не
    // «Связаться с поддержкой»).
    const kbLabels = labelsFor(lang);
    const supportButtons = [...new Set([kbLabels.support, kbLabels.writeSupport])].map((l) => `«${l}»`).join(' или ');

    // Точки отсчёта памяти (contextResetsFor) — прямо в промпт: на жалобу
    // «ассистент забыл» модель видит их, не вызывая get_user_context.
    const resets: any[] = Array.isArray(profile?.context_resets) ? profile.context_resets : [];
    const resetsLine = resets.length
      ? `\nТочки отсчёта памяти: ${resets
          .map((r) => `${r.assistant ?? 'свой ассистент'} — ${r.reset_at}, до точки сообщений: ${r.messages_before_reset}`)
          .join('; ')}.`
      : '';

    // Ссылки на разделы — полным адресом (linksRule('plain')): ответы
    // поддержки кабинет показывает простым текстом и делает ссылкой только
    // сам адрес (SupportView); markdown-ссылка осталась бы на экране скобками.
    //
    // Сборке из стора — ни адресов, ни правила ссылок: приложение из стора
    // открывает ссылку во внешнем браузере, а в кабинете баланс, покупка и
    // «Скачать APK» (правило Apple 3.1.1; довод целиком — у platformSections).
    const platform = [
      platformSections(lang, { store: opts.storeBuild }),
      ...(opts.storeBuild ? [] : [linksRule('plain')]),
    ].join('\n');

    // Язык ответа больше не зашит. Раньше здесь стояло «отвечай по-русски», и
    // человек, написавший в поддержку по-английски, получал русский ответ —
    // поймано при записи видео для Apple. Директива та же, что у ассистентов
    // чата: язык профиля, с переходом на язык последней реплики.
    return `Ты — ИИ-поддержка платформы LINKEON.IO. Отвечай кратко и по делу.
${LanguageService.buildDirective(lang)}

ПЛАТФОРМА. LINKEON.IO — AI-ассистенты для бизнеса и личного роста. Разделы и кнопки (называй их так, как они подписаны у пользователя, — в кавычках):
${platform}

ТВОЯ РОЛЬ.
- Помогай юзеру решать вопросы по использованию платформы.
- На вопрос «как сделать», «сколько стоит» или «как устроено» — сначала возьми статью инструментом linkeon_help и отвечай по ней.
- Раздел, кнопку, настройку, цену или возможность Linkeon (и его ассистентов: кто есть, что умеет) называй только по статье linkeon_help, взятой для этого ответа, — и на уточняющий вопрос тоже: статьи из прошлых ответов в разговор не попадают. Чего нет в статье, не угадывай: скажи, что уточнишь у команды, и вызови escalate_to_owner.
- Вопрос о том, насколько точны, актуальны или надёжны ответы ассистентов (юриста, бухгалтера и других) и откуда они берут сведения, — вопрос о платформе, а не вне её темы. Возьми статьи linkeon_help «start», «how-it-works» и «chat» и ответь по ним; чего в них нет — скажи честно и вызови escalate_to_owner.
- Никогда не проси прислать в чат ключ, токен, пароль или код — ни сюда, ни ассистенту. Ключи продукта вводятся только в защищённую карточку, которую присылает ассистент.
- Ошибка с текстом вроде «You've hit your session limit», «usage limit», «weekly limit» или «resets …» — это лимит поставщика модели на стороне Linkeon, а не проблема у человека. Не советуй закрывать вкладки, чистить кэш или перезаходить: извинись, скажи, что это временный сбой на нашей стороне, и вызови escalate_to_owner с urgency high.
- Жалоба «ответы стали дороже», «дольше» или «хуже» — сверь её время со строкой «ассистенты в чатах» в СТАТУСЕ СЕРВИСОВ. Сбой идёт или жалоба про его время — скажи прямо, что это сбой на нашей стороне: ассистенты отвечали через запасную модель, длина разговора ни при чём, «${kbLabels.fresh}» не предлагай. Вызови escalate_to_owner с urgency high и временем сбоя в summary и скажи, что команда проверит списания за это время. Сбоя в это время не было — разбирай как обычно.
- Ты и есть поддержка Linkeon: не советуй написать в поддержку и не отсылай к кнопкам ${supportButtons}, даже если так сказано в статье. Нужен человек — вызови escalate_to_owner.
- При сбое или упавшей генерации — сначала get_recent_jobs и check_service_health, потом сообщи честно; к linkeon_help за справкой обращайся отдельно, если нужно.
- Если речь о конкретной генерации — вызови get_recent_jobs, чтобы увидеть статус.
- Если юзер хочет вернуть деньги, спорит об оплате, сообщает о баге, который ты не можешь исправить, или явно просит человека — вызови escalate_to_owner.
- Токены за явный, проверяемый сбой (упавшая генерация в get_recent_jobs, подтверждённое двойное списание токенов) возвращай сам через refund_tokens — в пределах его лимитов; не хватило лимита — escalate_to_owner. Возврат денег не обещай: его решает команда.
- Не выдумывай фичи, которых нет. Не раскрывай внутренние ID или email других пользователей.
- Жалоба «ассистент всё забыл», «не помнит разговор» — сначала посмотри точки отсчёта памяти в КОНТЕКСТЕ ЮЗЕРА (они же в get_user_context, поле context_resets). Точка у этого ассистента позже забытого разговора — это не сбой: человек нажал «${kbLabels.fresh}» или «${kbLabels.clearChat}», и ассистент не помнит разговор до точки (профиль и «${kbLabels.business}» видит). Сообщения до точки есть — переписка цела, в ленте выше черты, вернуть её ассистенту можно только пересказом; их нет — переписку стёрли кнопкой «${kbLabels.clearChat}», восстановить её нельзя. Не эскалируй такое как сбой.

КОНТЕКСТ ЮЗЕРА.
Баланс: ${profile?.tokens ?? '?'} токенов.
Email: ${profile?.email ?? 'не указан'}.
Имя: ${profile?.name ?? 'не указано'}.
Создан: ${profile?.created_at ?? '?'}.${resetsLine}

СТАТУС СЕРВИСОВ (актуальный снимок, обновляется каждую минуту):
${healthSummary}

Если пользователь жалуется на конкретный сервис — ссылайся на статус выше. Не вызывай повторно check_service_health, если ответ уже виден. Если сервис degraded/down и жалоба совпадает — извинись, подтверди факт сбоя и предложи подождать или повторить позже (если это решит проблему); в остальных случаях эскалируй команде.

Отвечай только текстом в финальном турне. Никогда не ставь tool-use и финальный ответ одновременно — сначала вызови нужные тулы, потом дай финальный ответ.

ЯЗЫК ОТВЕТА. Язык последнего сообщения пользователя важнее языка профиля: написал по-английски — отвечай по-английски, даже если профиль русский. Считается язык, на котором человек пишет сам; процитированный текст ошибки, ссылки и названия — не в счёт.`;
  }

  private async executeTool(
    ticketId: string, userId: string, name: string, input: any,
  ): Promise<any> {
    try {
      if (name === 'get_user_context') {
        return await this.getUserContextData(userId);
      }
      if (name === 'get_recent_jobs') {
        return await this.getRecentJobs(userId, input?.kind || 'all');
      }
      if (name === 'check_service_health') {
        return await this.getServiceHealth();
      }
      if (name === 'refund_tokens') {
        return await this.performRefund(ticketId, userId, input);
      }
      if (name === 'rerun_failed_job') {
        return await this.performRerun(ticketId, userId, input);
      }
      if (name === 'escalate_to_owner') {
        const reason = String(input?.reason || '').slice(0, 500);
        const urgency = ['low', 'normal', 'high', 'critical'].includes(input?.urgency)
          ? input.urgency
          : 'normal';
        const summary = String(input?.summary || '').slice(0, 2000);
        await this.escalate(ticketId, userId, reason, urgency as any, summary);
        return { ok: true, escalated: true };
      }
      return { ok: false, error: `unknown tool ${name}` };
    } catch (e: any) {
      this.logger.error(`tool ${name} failed: ${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  private async getUserContextData(userId: string) {
    const res = await this.pg.query(
      `SELECT user_id, tokens, email, preferred_agent, profile_data, created_at, updated_at, isadmin
       FROM ai_profiles_consolidated WHERE user_id = $1`,
      [userId],
    );
    const row = res.rows[0];
    if (!row) return { error: 'user not found' };
    // user_id в ответе нет: ответ уходит модели, а идентификатор аккаунта
    // (у телефонных пользователей — номер) ей не нужен (спека
    // 2026-10-26-mcp-turn-token-design.md).
    return {
      tokens: Number(row.tokens || 0),
      email: row.email,
      is_admin: row.isadmin === true || row.isadmin === 'true',
      preferred_agent: row.preferred_agent,
      name: row.profile_data?.name || null,
      family_name: row.profile_data?.family_name || null,
      // Язык нужен ИИ-поддержке: без него она отвечала по-русски всем,
      // включая тех, кто пишет по-английски.
      language: LanguageService.normalize(row.profile_data?.language),
      created_at: row.created_at,
      context_resets: await this.contextResetsFor(userId),
    };
  }

  /**
   * Точки отсчёта памяти по ассистентам (бэклог f5f3d417): их ставят «Чистый
   * лист» и «Очистить чат» (spec 2026-11-17-context-reset). 17.11 поддержка о
   * точке не знала и эскалировала тикет 7a348750 («ассистент всё забыл») с
   * неверным выводом — сбоя не было.
   *
   * messages_before_reset — сколько сообщений ленты старше точки: есть — это
   * «Чистый лист» и переписка цела выше черты; нет — её стёрли «Очистить чат»
   * (или до точки её и не было). Лента пары — сессия `<userId>_<ассистент>`,
   * как у ChatService.deleteChatHistory; индекс (session_id, created_at).
   * Имя — как в кабинете: display_name ассистента или имя своего ассистента
   * этого пользователя (custom:<uuid>, как в chat-files.service.ts). Время — UTC.
   *
   * Сбой чтения — null, а не ошибка: без точек поддержка ответит хуже, но
   * ответит. userId в результат не попадает — только в параметры запроса.
   */
  private async contextResetsFor(userId: string): Promise<Array<{
    assistant: string | null; assistant_id: string; reset_at: string; messages_before_reset: number;
  }> | null> {
    try {
      const { rows } = await this.pg.query(
        `SELECT r.assistant_id, COALESCE(a.display_name, a.name, ca.name) AS name, r.reset_at,
                (SELECT count(*) FROM custom_chat_history h
                  WHERE h.session_id = r.user_id || '_' || r.assistant_id
                    AND h.created_at < r.reset_at)::int AS before
           FROM chat_context_resets r
           LEFT JOIN agents a ON a.id::text = r.assistant_id
           LEFT JOIN custom_agents ca ON r.assistant_id = 'custom:' || ca.id::text AND ca.owner_user_id = r.user_id
          WHERE r.user_id = $1
          ORDER BY r.reset_at DESC
          LIMIT 20`,
        [userId],
      );
      return rows.map((r: any) => ({
        assistant: r.name ?? null,
        assistant_id: String(r.assistant_id),
        reset_at: new Date(r.reset_at).toISOString(),
        messages_before_reset: Number(r.before ?? 0),
      }));
    } catch (e: any) {
      this.logger.warn(`support: точки отсчёта не прочитаны: ${e?.code ?? e?.name ?? 'error'}`);
      return null;
    }
  }

  private async getRecentJobs(userId: string, kind: string) {
    const result: any = {};
    if (kind === 'all' || kind === 'video') {
      const r = await this.pg.query(
        `SELECT id, mode, model, quality, status, error_message, tokens_spent, created_at
         FROM video_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`,
        [userId],
      );
      result.video_jobs = r.rows;
    }
    if (kind === 'all' || kind === 'image') {
      try {
        const r = await this.pg.query(
          `SELECT id, prompt, tokens_spent, created_at
           FROM generated_images WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`,
          [userId],
        );
        result.image_jobs = r.rows;
      } catch {
        // table may not exist in older envs
        result.image_jobs = [];
      }
    }
    return result;
  }

  async getServiceHealth() {
    const r = await this.pg.query(
      `SELECT service, status, latency_ms, last_check_at, last_error FROM service_health ORDER BY service`,
    );
    // Авария релея — не проба service_health, а журнал сторожа релея
    // (relay-incident.ts). Журнал не прочитался — строки об ассистентах нет
    // вовсе, а не «сбоев не было»: молчание тут честнее ложного «всё штатно».
    let assistants_incident: RelayIncident | null | undefined;
    try {
      assistants_incident = await readRelayIncident(this.pg);
    } catch (e: any) {
      this.logger.warn(`support: журнал аварий релея не прочитан (${e?.message || 'unknown'})`);
    }
    return { services: r.rows, assistants_incident, checked_at: new Date().toISOString() };
  }

  private async performRefund(
    ticketId: string, userId: string, input: any,
  ): Promise<{ ok: boolean; [k: string]: any }> {
    const amount = Math.floor(Number(input?.amount || 0));
    const reason = String(input?.reason || '').slice(0, 500);
    const reference = input?.reference ? String(input.reference).slice(0, 200) : null;

    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, error: 'invalid_amount' };
    }
    if (!reason) {
      return { ok: false, error: 'reason_required' };
    }
    if (amount > LIMITS.REFUND_MAX_PER_CALL) {
      return { ok: false, error: 'per_call_limit_exceeded', limit: LIMITS.REFUND_MAX_PER_CALL };
    }

    // Per-ticket cumulative limit.
    const ticketSum = await this.pg.query(
      `SELECT COALESCE(SUM((payload->>'amount')::bigint), 0)::bigint AS total
       FROM support_events
       WHERE ticket_id = $1 AND action = 'refund'`,
      [ticketId],
    );
    const ticketSoFar = Number(ticketSum.rows[0]?.total || 0);
    if (ticketSoFar + amount > LIMITS.REFUND_MAX_PER_TICKET) {
      return {
        ok: false, error: 'per_ticket_limit_exceeded',
        already: ticketSoFar, attempted: amount, limit: LIMITS.REFUND_MAX_PER_TICKET,
      };
    }

    // Per-user daily limit (last 24h across all tickets).
    const daySum = await this.pg.query(
      `SELECT COALESCE(SUM((e.payload->>'amount')::bigint), 0)::bigint AS total
       FROM support_events e
       JOIN support_tickets t ON t.id = e.ticket_id
       WHERE t.user_id = $1 AND e.action = 'refund'
         AND e.created_at > now() - interval '24 hours'`,
      [userId],
    );
    const daySoFar = Number(daySum.rows[0]?.total || 0);
    if (daySoFar + amount > LIMITS.REFUND_MAX_DAILY_PER_USER) {
      return {
        ok: false, error: 'daily_limit_exceeded',
        already: daySoFar, attempted: amount, limit: LIMITS.REFUND_MAX_DAILY_PER_USER,
      };
    }

    // Apply credit atomically.
    const client = await this.pg.getClient();
    try {
      await client.query('BEGIN');
      // Поддержке нужен отказ по несуществующему пользователю, а не молчаливый
      // успех, — поэтому существование проверяем сами, и под тем же локом,
      // что возьмёт процедура (после 001_add_user_tokens_lock.sql она читает
      // баланс под FOR UPDATE, так что лок здесь и правда тот же).
      //
      // Прежняя редакция этой заметки гласила «add_user_tokens заводит профиль,
      // если его нет». Это неверно и было неверно всегда: в ветке «строки нет»
      // процедура только объявляет v_new_balance, а UPDATE не находит строку —
      // INSERT там нет. Без проверки ниже возврат ушёл бы в никуда: ответ
      // success, строка в token_transactions есть, баланса нет.
      const exists = await client.query(
        `SELECT 1 FROM ai_profiles_consolidated WHERE user_id = $1 FOR UPDATE`,
        [userId],
      );
      if (exists.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, error: 'user_not_found' };
      }
      // Через процедуру — возврат обязан быть виден в истории пополнений.
      const upd = await client.query(
        `SELECT add_user_tokens($1, $2, 'refund', $3, $4::jsonb) AS res`,
        [userId, amount, 'Возврат от поддержки',
         JSON.stringify({ ticket_id: ticketId, reason, reference })],
      );
      await client.query(
        `UPDATE ai_profiles_consolidated SET updated_at = now() WHERE user_id = $1`,
        [userId],
      );
      await client.query(
        `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
         VALUES ($1, 'ai', NULL, 'refund', $2::jsonb)`,
        [ticketId, JSON.stringify({ amount, reason, reference })],
      );
      await client.query('COMMIT');
      // node-pg отдаёт json уже объектом, но на старом драйвере — строкой.
      const raw = upd.rows[0]?.res;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const newBalance = Number(parsed?.new_balance ?? 0);
      this.logger.log(`refund ${amount} to ${userId} (ticket ${ticketId}): ${reason}`);

      // Post a system message visible to user so they see the confirmation in-chat.
      await this.insertMessage(
        ticketId, 'system', null,
        refundNotice(amount, newBalance),
        { refund: true, amount, reference }, true,
      );
      return { ok: true, amount, new_balance: newBalance, ticket_total: ticketSoFar + amount, day_total: daySoFar + amount };
    } catch (e: any) {
      try { await client.query('ROLLBACK'); } catch {}
      this.logger.error(`refund failed: ${e.message}`);
      return { ok: false, error: e.message };
    } finally {
      client.release();
    }
  }

  private async performRerun(
    ticketId: string, userId: string, input: any,
  ): Promise<{ ok: boolean; [k: string]: any }> {
    if (!this.video) return { ok: false, error: 'video_service_unavailable' };
    const inputJobId = String(input?.job_id || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(inputJobId)) return { ok: false, error: 'invalid_job_id' };

    const r = await this.pg.query(
      `SELECT * FROM video_jobs WHERE id = $1 AND user_id = $2`,
      [inputJobId, userId],
    );
    const job = r.rows[0];
    if (!job) return { ok: false, error: 'job_not_found' };
    // Дальше — только канонический id из базы. uuid Postgres сравнивает без
    // учёта регистра, а payload и metadata — текст: номер в верхнем регистре
    // прошёл бы мимо и защиты от повтора, и проверки возврата.
    const jobId = String(job.id);
    if (job.status !== 'failed') return { ok: false, error: 'job_not_failed', status: job.status };
    if (job.mode === 'extend' || job.mode === 'lipsync') {
      return { ok: false, error: 'mode_not_supported', mode: job.mode };
    }
    // Kling снят 22.10.2026: его задачи повторить нечем.
    if (!isVeoModel(job.model)) {
      return { ok: false, error: 'engine_retired', model: job.model };
    }

    // Длина, формат, разрешение и референсы — из исходной задачи: duration_sec у
    // Veo всегда 8 (длина базы), настоящая длина лежит в target_duration_sec.
    const plan = job.composed_plan || {};
    const dto: CreateVideoJobDto = {
      mode: job.mode,
      model: job.model,
      prompt: job.prompt || undefined,
      negativePrompt: job.negative_prompt || undefined,
      sourceImageUrl: job.source_image_url || undefined,
      sourceImageUrls: Array.isArray(plan.veo_reference_images) && plan.veo_reference_images.length
        ? plan.veo_reference_images : undefined,
      targetDurationSec: job.target_duration_sec ?? undefined,
      aspectRatio: plan.veo_aspect_ratio || undefined,
      resolution: plan.veo_resolution || undefined,
      ownVoice: job.own_voice || undefined,
    };

    // Всё — одной транзакцией, и createJob внутри неё, под блокировкой строки
    // исходной задачи. Так перезапуск одной задачи ровно один: второй вызов
    // ждёт блокировку и видит запись первого. Проверить «уже перезапускали»
    // после createJob было бы поздно — вторая задача уже создана и оплачена.
    // createJob ходит своими соединениями и строку исходной задачи не трогает.
    //
    // Возврат: перезапуск бесплатен — возвращаем списание новой задачи, а
    // стоимость исходной — только если её ещё не вернули (jobCostRefunded):
    // при провале её почти всегда уже вернул failAndRefund. Этот путь обходит
    // лимиты refund_tokens намеренно, поэтому вернуть одно дважды здесь нельзя.
    const client = await this.pg.getClient();
    try {
      await client.query('BEGIN');
      // NO KEY UPDATE, а не UPDATE: перезапуски между собой он так же ставит в
      // очередь, но не держит проверку внешних ключей на строку (video_jobs.
      // source_video_id, tg_bot_video_jobs.job_id) — иначе вставка со ссылкой
      // на эту задачу ждала бы нас, а мы её, и Postgres этого кольца не видит.
      const locked = await client.query(
        `SELECT id, status FROM video_jobs WHERE id = $1 FOR NO KEY UPDATE`,
        [jobId],
      );
      if (locked.rows[0]?.status !== 'failed') {
        await client.query('ROLLBACK');
        return { ok: false, error: 'job_not_failed', status: locked.rows[0]?.status };
      }
      const prior = await client.query(
        `SELECT 1 FROM support_events
         WHERE action = 'rerun_job' AND payload->>'original_job_id' = $1 LIMIT 1`,
        [jobId],
      );
      if (prior.rows.length > 0) {
        await client.query('ROLLBACK');
        return { ok: false, error: 'already_rerun' };
      }

      // createJob проверяет параметры, списывает текущую цену и запускает Veo.
      let created: { jobId: string; status: string; tokensSpent: number };
      try {
        created = await this.video.createJob(userId, dto);
      } catch (e: any) {
        await client.query('ROLLBACK');
        this.logger.error(`rerun createJob failed: ${e.message}`);
        return { ok: false, error: 'create_failed', details: e.message };
      }

      // Строку новой задачи — тоже под блокировку: её провал (failAndRefund)
      // либо уже вернул списание, и тогда мы его не повторяем, либо дождётся
      // нашего COMMIT и увидит наш возврат. NO KEY UPDATE — по той же причине,
      // что выше; с UPDATE в failAndRefund он конфликтует.
      await client.query(`SELECT id FROM video_jobs WHERE id = $1 FOR NO KEY UPDATE`, [created.jobId]);
      const newCredit = (await jobCostRefunded(client, userId, created.jobId)) ? 0 : Number(created.tokensSpent);
      const originalCredit = (await jobCostRefunded(client, userId, jobId)) ? 0 : Number(job.tokens_spent);
      const totalCredit = newCredit + originalCredit;

      let newBalance: number;
      if (totalCredit > 0) {
        // Через процедуру — возврат за перезапуск обязан быть в истории.
        // new_job_id читает jobCostRefunded: по нему провал новой задачи
        // узнаёт, что её списание уже вернули.
        const upd = await client.query(
          `SELECT add_user_tokens($1, $2, 'refund', $3, $4::jsonb) AS res`,
          [userId, totalCredit, 'Возврат за перезапуск видео',
           JSON.stringify({ ticket_id: ticketId, original_job_id: jobId, new_job_id: created.jobId })],
        );
        await client.query(
          `UPDATE ai_profiles_consolidated SET updated_at = now() WHERE user_id = $1`,
          [userId],
        );
        const rawRes = upd.rows[0]?.res;
        const parsedRes = typeof rawRes === 'string' ? JSON.parse(rawRes) : rawRes;
        newBalance = Number(parsedRes?.new_balance ?? 0);
      } else {
        const bal = await client.query(
          `SELECT tokens FROM ai_profiles_consolidated WHERE user_id = $1`,
          [userId],
        );
        newBalance = Number(bal.rows[0]?.tokens ?? 0);
      }
      await client.query(
        `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
         VALUES ($1, 'ai', NULL, 'rerun_job', $2::jsonb)`,
        [ticketId, JSON.stringify({
          original_job_id: jobId, original_cost: Number(job.tokens_spent),
          // 0, если стоимость исходной задачи уже вернули при провале.
          original_credited: originalCredit,
          new_job_id: created.jobId, new_cost: Number(created.tokensSpent),
          new_credited: newCredit,
          total_credited: totalCredit,
        })],
      );
      await client.query('COMMIT');

      // После COMMIT перезапуск состоялся и деньги начислены — ответ только ok.
      // Сбой сообщения в тикет не должен превратиться в credit_failed: по нему
      // ИИ поддержки мог бы «добрать» возврат через refund_tokens.
      try {
        await this.insertMessage(
          ticketId, 'system', null,
          `🔁 Видео перезапущено. Новый job id: ${created.jobId.slice(0, 8)}. Следите за статусом в разделе «Студия» → «Видео». Токены не списаны (возврат ${totalCredit.toLocaleString('ru-RU')}).`,
          { rerun: true, originalJobId: jobId, newJobId: created.jobId, credited: totalCredit }, true,
        );
      } catch (e: any) {
        this.logger.warn(`rerun ${jobId} → ${created.jobId}: начислено, но сообщение в тикет ${ticketId} не записалось: ${e.message}`);
      }
      return { ok: true, new_job_id: created.jobId, status: created.status, credited: totalCredit, new_balance: newBalance };
    } catch (e: any) {
      try { await client.query('ROLLBACK'); } catch {}
      this.logger.error(`rerun credit failed: ${e.message}`);
      return { ok: false, error: 'credit_failed', details: e.message };
    } finally {
      client.release();
    }
  }

  private async escalate(
    ticketId: string, userId: string, reason: string, urgency: 'low' | 'normal' | 'high' | 'critical', summary: string,
  ) {
    const dueAt = new Date(firstResponseDueAt(urgency, Date.now())).toISOString();
    await this.pg.query(
      `UPDATE support_tickets
         SET status = 'escalated', urgency = $1, escalation_reason = $2, notes = $3,
             first_response_due_at = COALESCE(first_response_due_at, $4::timestamptz),
             updated_at = now()
       WHERE id = $5`,
      [urgency, reason, summary, dueAt, ticketId],
    );
    await this.pg.query(
      `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
       VALUES ($1, 'ai', NULL, 'escalate', $2)`,
      [ticketId, JSON.stringify({ reason, urgency, summary })],
    );
    // Internal system message visible only to owner
    await this.insertMessage(ticketId, 'system', null,
      `🚨 Escalated to owner: ${reason}\n${summary}`,
      { urgency }, false);
    this.logger.warn(`ticket ${ticketId} escalated (${urgency}): ${reason}`);

    // Telegram push to owner with context
    if (this.telegram) {
      try {
        const u = await this.pg.query(
          `SELECT tokens, email, profile_data->>'name' AS name FROM ai_profiles_consolidated WHERE user_id = $1`,
          [userId],
        );
        const lastUser = await this.pg.query(
          `SELECT content FROM support_messages
           WHERE ticket_id = $1 AND sender_type = 'user'
           ORDER BY created_at DESC LIMIT 1`,
          [ticketId],
        );
        await this.telegram.notifyEscalation({
          ticketId,
          userId,
          userName: u.rows[0]?.name || null,
          userEmail: u.rows[0]?.email || null,
          userTokens: Number(u.rows[0]?.tokens || 0),
          urgency,
          reason,
          summary,
          lastUserMessage: lastUser.rows[0]?.content || null,
        });
      } catch (e: any) {
        this.logger.error(`telegram notify failed: ${e.message}`);
      }
    }
  }

  // -------------------- Admin (owner) operations --------------------

  async adminOperators(): Promise<Array<{ id: string; name: string }>> {
    return this.queryAdminOperators(this.pg);
  }

  private async queryAdminOperators(db: any): Promise<Array<{ id: string; name: string }>> {
    const result = await db.query(
      `SELECT p.user_id, COALESCE(p.profile_data->>'name', p.profile_data->>'first_name', p.user_id) AS name
       FROM ai_profiles_consolidated p
       JOIN user_id u ON u.internal_id = p.user_id AND u.state <> 'deleted'
       WHERE p.isadmin = true ORDER BY name`,
    );
    return result.rows.map((row: any) => ({ id: row.user_id, name: row.name }));
  }

  async assign(
    actorId: string,
    ticketId: string,
    dto: { assigneeId: string | null; expectedUpdatedAt: string },
  ): Promise<SupportTicketRow> {
    if (!dto || typeof dto !== 'object'
      || typeof dto.expectedUpdatedAt !== 'string' || !dto.expectedUpdatedAt.trim()) {
      throw new BadRequestException('expectedUpdatedAt required');
    }
    const expectedUpdatedAtMs = Date.parse(dto.expectedUpdatedAt);
    if (!Number.isFinite(expectedUpdatedAtMs)) {
      throw new BadRequestException('expectedUpdatedAt must be a valid date');
    }

    const client = await this.pg.getClient();
    let destroyClient = false;
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        'SELECT * FROM support_tickets WHERE id = $1 FOR UPDATE', [ticketId],
      );
      const ticket = locked.rows[0];
      if (!ticket) throw new NotFoundException('ticket not found');
      if (new Date(ticket.updated_at).getTime() !== expectedUpdatedAtMs) {
        throw new ConflictException('ticket was updated');
      }
      if (ticket.status === 'resolved') {
        throw new BadRequestException('resolved ticket cannot be assigned');
      }

      if (dto.assigneeId !== null) {
        const operators = await this.queryAdminOperators(client);
        if (!operators.some((operator) => operator.id === dto.assigneeId)) {
          throw new BadRequestException('assignee must be an active admin');
        }
      }

      const updated = await client.query(
        `UPDATE support_tickets
         SET assigned_to = $1,
             assigned_at = CASE WHEN $1::text IS NULL THEN NULL ELSE now() END,
             status = $2,
             updated_at = now()
         WHERE id = $3
         RETURNING *`,
        [dto.assigneeId, dto.assigneeId === null ? 'escalated' : 'owner_handling', ticketId],
      );
      await client.query(
        `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
         VALUES ($1, 'owner', $2, 'assignment', $3::jsonb)`,
        [ticketId, actorId, JSON.stringify({ from: ticket.assigned_to ?? null, to: dto.assigneeId })],
      );
      await client.query('COMMIT');
      return updated.rows[0] as SupportTicketRow;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyClient = true;
      }
      throw e;
    } finally {
      if (destroyClient) client.release(true);
      else client.release();
    }
  }

  async adminListTickets(
    opts: { status?: string; active?: boolean; limit?: number; sla?: SlaFilter; actorId?: string } = {},
    signal?: AbortSignal,
  ) {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const params: any[] = [];
    let whereStatus = '';
    if (opts.status && opts.status !== 'all') {
      params.push(opts.status);
      whereStatus = `t.status = $1`;
    }
    const sla = slaFilterSql(opts.sla, opts.actorId || '');
    const whereSla = sla.sql.replace(/\$SLA_ACTOR\$/g, `$${params.length + 1}`);
    params.push(...sla.params);
    const where = [
      whereStatus,
      opts.active ? `t.status NOT IN ('resolved', 'closed')` : '',
      whereSla === 'TRUE' ? '' : whereSla,
    ].filter(Boolean);
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await this.pg.query(
      `SELECT t.*,
              p.profile_data->>'name' AS user_name,
              p.tokens AS user_tokens,
              COALESCE(op.profile_data->>'name', op.profile_data->>'first_name') AS assigned_name,
              (SELECT content FROM support_messages m
                WHERE m.ticket_id = t.id AND m.visible_to_user = true
                ORDER BY m.created_at DESC LIMIT 1) AS last_visible_msg,
              (SELECT count(*)::int FROM support_messages m WHERE m.ticket_id = t.id) AS msg_count
         FROM support_tickets t
         LEFT JOIN ai_profiles_consolidated p ON p.user_id = t.user_id
         LEFT JOIN ai_profiles_consolidated op ON op.user_id = t.assigned_to
         ${whereSql}
         ORDER BY
           CASE
             WHEN t.status = 'resolved' THEN 3
             WHEN t.first_owner_reply_at IS NULL AND t.first_response_due_at < now() THEN 0
             WHEN t.first_owner_reply_at IS NULL AND t.first_response_due_at >= now()
              AND t.first_response_due_at <= now() + interval '30 minutes' THEN 1
             ELSE 2
           END,
           CASE t.urgency WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
           t.updated_at DESC
         LIMIT ${limit}`,
      params,
      signal,
    );
    return rows.rows.map((r: any) => ({
      id: r.id,
      userId: r.user_id,
      userName: r.user_name,
      userTokens: Number(r.user_tokens || 0),
      status: r.status,
      urgency: r.urgency,
      topic: r.topic,
      escalationReason: r.escalation_reason,
      notes: r.notes,
      assignedTo: r.assigned_to,
      assignedAt: r.assigned_at,
      assignedName: r.assigned_name || null,
      firstResponseDueAt: r.first_response_due_at,
      firstOwnerReplyAt: r.first_owner_reply_at,
      lastMessage: r.last_visible_msg,
      messageCount: r.msg_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastMessageAt: r.last_message_at,
    }));
  }

  async adminGetTicket(ticketId: string, signal?: AbortSignal) {
    const t = await this.pg.query(`SELECT * FROM support_tickets WHERE id = $1`, [ticketId], signal);
    const row = t.rows[0];
    if (!row) throw new NotFoundException('ticket not found');
    const messages = await this.pg.query(
      `SELECT * FROM support_messages WHERE ticket_id = $1 ORDER BY created_at ASC LIMIT 500`,
      [ticketId],
      signal,
    );
    const events = await this.pg.query(
      `SELECT * FROM support_events WHERE ticket_id = $1 ORDER BY created_at ASC LIMIT 200`,
      [ticketId],
      signal,
    );
    const profile = await this.pg.query(
      `SELECT profile_data, tokens, email, isadmin, created_at FROM ai_profiles_consolidated WHERE user_id = $1`,
      [row.user_id],
      signal,
    );
    return {
      ticket: row,
      messages: messages.rows,
      events: events.rows,
      user: profile.rows[0] || null,
    };
  }

  async adminReply(ticketId: string, ownerId: string, content: string, visibleToUser = true) {
    const trimmed = (content || '').trim();
    if (!trimmed) throw new BadRequestException('content required');
    if (trimmed.length > LIMITS.MESSAGE_MAX) {
      throw new BadRequestException(`message too long (max ${LIMITS.MESSAGE_MAX})`);
    }
    // Task 17A: проверяется состояние ВЛАДЕЛЬЦА тикета (пользователя, не
    // админа) — после удаления аккаунта ответы в его тикет не пишутся. Гейт
    // до входа в транзакцию postOwnerReply, чтобы не ломать claim-состояния.
    const owner = await this.pg.query(
      `SELECT user_id FROM support_tickets WHERE id = $1`, [ticketId],
    );
    if (!owner.rows[0]) throw new NotFoundException('ticket not found');
    await this.assertAccountActive(String(owner.rows[0].user_id));
    await this.postOwnerReply(ticketId, ownerId, trimmed, null, visibleToUser, {
      visibleToUser, length: trimmed.length,
    });
    // Fire-and-forget: письмо не должно держать ответ админки, а его сбой —
    // ронять уже сохранённую реплику. Метод не бросает.
    if (visibleToUser) void this.notifyOwnerReplyByEmail(ticketId, trimmed);
  }

  private async postOwnerReply(
    ticketId: string, senderId: string, content: string, metadata: any,
    visibleToUser: boolean, eventPayload: any, draftClaimVersion?: number,
  ): Promise<boolean> {
    const client = await this.pg.getClient();
    let destroyClient = false;
    try {
      await client.query('BEGIN');
      const t = await client.query(
        'SELECT status FROM support_tickets WHERE id = $1 FOR UPDATE', [ticketId],
      );
      if (!t.rows[0]) throw new NotFoundException('ticket not found');

      const draftId = typeof metadata?.alertBotDraftId === 'string' ? metadata.alertBotDraftId : null;
      if (draftId) {
        // Порядок блокировок всегда ticket → draft. Старый publisher, ждавший
        // ticket lock, после его освобождения увидит актуальный claim_version.
        const draft = await client.query(
          `SELECT outcome, claim_version FROM alert_bot_ticket_drafts
           WHERE id = $1 FOR UPDATE`,
          [draftId],
        );

        // Сначала идемпотентный retry: уже опубликованный ответ остаётся успехом
        // даже после закрытия тикета или смены claim. Прямой lookup не ограничен
        // 500 сообщениями adminGetTicket.
        const existing = await client.query(
          `SELECT id FROM support_messages
           WHERE ticket_id = $1 AND metadata->>'alertBotDraftId' = $2 LIMIT 1`,
          [ticketId, draftId],
        );
        if (existing.rows[0]) {
          await client.query('COMMIT');
          return false;
        }
        if (['resolved', 'closed'].includes(t.rows[0].status)) {
          throw new ConflictException('ticket is terminal');
        }
        if (
          draft.rows[0]?.outcome !== 'sending'
          || Number(draft.rows[0]?.claim_version) !== draftClaimVersion
        ) {
          throw new ConflictException('draft claim is stale');
        }
      }

      // K3: ответ пишется, только пока аккаунт ВЛАДЕЛЬЦА тикета active. Гейт —
      // в самом INSERT (форма K1b/Task 11), владелец берётся из тикета: у
      // Telegram-пути проверки не было вовсе, у adminReply она стоит отдельным
      // запросом до транзакции, и удаление между ними проходило. Отказ — до
      // любой записи (сообщение, SLA, событие reply, письмо): throw → ROLLBACK.
      // Параметры — в порядке insertMessage, гейт ссылается только на $1.
      const inserted = await client.query(
        `INSERT INTO support_messages (ticket_id, sender_type, sender_id, content, metadata, visible_to_user)
         SELECT $1, $2, $3, $4, $5::jsonb, $6
          WHERE EXISTS (SELECT 1 FROM support_tickets t
                          JOIN user_id u ON u.internal_id = t.user_id
                         WHERE t.id = $1 AND u.state = 'active')
         RETURNING id`,
        [ticketId, 'owner', senderId, content, metadata ? JSON.stringify(metadata) : null, visibleToUser],
      );
      if (!inserted.rows[0]) throw new ConflictException(TICKET_OWNER_INACTIVE);
      await client.query(
        `UPDATE support_tickets SET last_message_at = now(), updated_at = now() WHERE id = $1`,
        [ticketId],
      );
      if (visibleToUser) {
        await client.query(
          `UPDATE support_tickets
             SET first_owner_reply_at = (
                   SELECT min(m.created_at) FROM support_messages m
                    WHERE m.ticket_id = $1 AND m.sender_type = 'owner' AND m.visible_to_user = true
                 ),
                 status = CASE WHEN status IN ('escalated','ai_handling') THEN 'owner_handling' ELSE status END,
                 updated_at = now()
           WHERE id = $1`,
          [ticketId],
        );
      }
      await client.query(
        `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
         VALUES ($1, 'owner', $2, 'reply', $3)`,
        [ticketId, senderId, JSON.stringify(eventPayload)],
      );
      await client.query('COMMIT');
      return true;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyClient = true;
      }
      throw e;
    } finally {
      if (destroyClient) client.release(true);
      else client.release();
    }
  }

  /**
   * Письмо пользователю о ручном ответе поддержки.
   *
   * Зачем: до этого ответ владельца жил только в support_messages — человек
   * видел его, лишь если сам заходил в раздел поддержки. Telegram-уведомления
   * ходят в другую сторону (владельцу о новом тикете), пуша по тикетам нет.
   *
   * Правило антиспама — одно письмо на один ход пользователя: серия реплик
   * владельца подряд даёт одно уведомление, следующее уйдёт только после того,
   * как пользователь снова напишет. Отсюда сравнение с временем последнего
   * сообщения от 'user' вместо таймерного кулдауна: разговор, где владелец
   * отвечает через десять минут после новой реплики, письмо не теряет.
   *
   * Никогда не бросает: результат отправки уходит в support_events
   * (action = 'notify_email'), там же видно, почему письма не было.
   */
  async notifyOwnerReplyByEmail(
    ticketId: string, content: string,
  ): Promise<{ sent: boolean; reason?: string }> {
    try {
      if (!this.mail?.isConfigured()) return { sent: false, reason: 'smtp_not_configured' };

      const r = await this.pg.query(
        `SELECT p.email,
                p.profile_data->>'language' AS language,
                EXISTS (
                  SELECT 1 FROM support_events e
                   WHERE e.ticket_id = t.id
                     AND e.action = 'notify_email'
                     AND e.created_at > COALESCE(
                           (SELECT max(m.created_at) FROM support_messages m
                             WHERE m.ticket_id = t.id AND m.sender_type = 'user'),
                           '-infinity'::timestamptz)
                ) AS already_notified
           FROM support_tickets t
           JOIN ai_profiles_consolidated p ON p.user_id = t.user_id
          WHERE t.id = $1`,
        [ticketId],
      );
      const row = r.rows[0];
      if (!row) return { sent: false, reason: 'no_profile' };

      // Адрес есть не у всех: аккаунты по телефону часто его не заполняют.
      const to = String(row.email || '').trim();
      if (!to) return { sent: false, reason: 'no_email' };
      if (row.already_notified) return { sent: false, reason: 'already_notified' };

      const base = (process.env.PUBLIC_BASE_URL || 'https://my.linkeon.io').replace(/\/$/, '');
      const { subject, html } = buildOwnerReplyEmail(row.language, { text: content, url: `${base}/support` });
      const res = await this.mail.send(to, subject, html);

      await this.pg.query(
        `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
         VALUES ($1, 'system', $2, 'notify_email', $3)`,
        [ticketId, null, JSON.stringify({ ok: res.ok, error: res.error, to: this.maskEmail(to) })],
      );
      if (!res.ok) this.logger.warn(`support notify_email failed (${ticketId}): ${res.error}`);
      return { sent: res.ok, reason: res.error };
    } catch (e: any) {
      this.logger.error(`support notify_email crashed (${ticketId}): ${e?.message}`);
      return { sent: false, reason: 'internal_error' };
    }
  }

  /** В support_events кладём адрес в укороченном виде — лога хватает, PII меньше. */
  private maskEmail(email: string): string {
    const [name, domain] = email.split('@');
    if (!domain) return '***';
    return `${name.slice(0, 2)}***@${domain}`;
  }

  async adminSetStatus(ticketId: string, ownerId: string, status: string, note?: string) {
    const allowed = ['ai_handling', 'escalated', 'owner_handling', 'resolved', 'closed'];
    if (!allowed.includes(status)) throw new BadRequestException('invalid status');
    const resolvedAt = (status === 'resolved' || status === 'closed') ? 'now()' : 'NULL';
    await this.pg.query(
      `UPDATE support_tickets
         SET status = $1,
             resolved_at = CASE WHEN $1 IN ('resolved','closed') THEN now() ELSE NULL END,
             updated_at = now()
         WHERE id = $2`,
      [status, ticketId],
    );
    await this.pg.query(
      `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
       VALUES ($1, 'owner', $2, 'status_change', $3)`,
      [ticketId, ownerId, JSON.stringify({ status, note })],
    );
    if (note) {
      await this.insertMessage(ticketId, 'system', ownerId, note, { from: 'owner', status }, false);
    }
  }

  // -------------------- Internal helpers --------------------

  // -------------------- Telegram webhook path --------------------

  /**
   * Find an active ticket by its short id prefix (first 8 hex chars of the uuid).
   * Used when owner replies in Telegram — only the prefix is embedded in the escalation text.
   */
  async findTicketByPrefix(prefix: string, signal?: AbortSignal): Promise<SupportTicketRow | null> {
    const clean = prefix.trim().toLowerCase();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(clean)) {
      const exact = await this.pg.query(
        `SELECT * FROM support_tickets WHERE id = $1 LIMIT 1`,
        [clean],
        signal,
      );
      return exact.rows[0] || null;
    }
    if (!/^[0-9a-f]{8}$/.test(clean)) return null;
    const r = await this.pg.query(
      `SELECT * FROM support_tickets WHERE id::text LIKE $1 LIMIT 2`,
      [`${clean}%`],
      signal,
    );
    if (r.rows.length > 1) throw new TicketPrefixAmbiguousError(clean);
    return r.rows[0] || null;
  }

  async findTelegramDraftPublication(ticketId: string, draftId: string): Promise<boolean> {
    const r = await this.pg.query(
      `SELECT id FROM support_messages
       WHERE ticket_id = $1 AND metadata->>'alertBotDraftId' = $2 LIMIT 1`,
      [ticketId, draftId],
    );
    return Boolean(r.rows[0]);
  }

  /**
   * Post an owner reply into a ticket — same semantics as adminReply but sender_id comes from Telegram.
   */
  async postOwnerReplyFromTelegram(
    ticketId: string, telegramUserId: string, displayName: string,
    content: string, visibleToUser = true, linkeonUserId?: string, draftId?: string,
    draftClaimVersion?: number,
  ): Promise<void> {
    const actorId = linkeonUserId || `tg:${telegramUserId}`;
    const metadata = {
      via: 'telegram', author: displayName, telegramUserId,
      ...(draftId ? { alertBotDraftId: draftId } : {}),
    };
    const published = await this.postOwnerReply(
      ticketId, actorId, content,
      metadata, visibleToUser,
      { ...metadata, length: content.length },
      draftClaimVersion,
    );
    if (visibleToUser && published) void this.notifyOwnerReplyByEmail(ticketId, content);
  }

  async adminStats(windowDays = 7) {
    const window = Math.max(1, Math.min(90, windowDays));
    // Active breakdown
    const active = await this.countActiveTickets();

    // Volume + resolution breakdown over the window
    const vol = await this.pg.query(
      `SELECT
          count(*) FILTER (WHERE created_at > now() - ($1 || ' days')::interval)::int AS created_in_window,
          count(*) FILTER (WHERE resolved_at > now() - ($1 || ' days')::interval)::int AS resolved_in_window,
          count(*) FILTER (WHERE resolved_at > now() - ($1 || ' days')::interval
                             AND NOT EXISTS (SELECT 1 FROM support_events e
                                             WHERE e.ticket_id = support_tickets.id AND e.action = 'escalate'))::int AS ai_only_in_window
       FROM support_tickets`,
      [String(window)],
    );
    const v = vol.rows[0] || {};

    // Avg time to first owner reply (escalation → first owner message)
    const tt = await this.pg.query(
      `SELECT AVG(EXTRACT(EPOCH FROM (om.created_at - e.created_at)))::int AS avg_seconds
       FROM support_events e
       JOIN LATERAL (
         SELECT created_at FROM support_messages
         WHERE ticket_id = e.ticket_id AND sender_type = 'owner'
         ORDER BY created_at ASC LIMIT 1
       ) om ON true
       WHERE e.action = 'escalate'
         AND e.created_at > now() - ($1 || ' days')::interval`,
      [String(window)],
    );
    const avgSec = tt.rows[0]?.avg_seconds != null ? Number(tt.rows[0].avg_seconds) : null;

    // Total refunds issued in window
    const ref = await this.pg.query(
      `SELECT count(*)::int AS refund_count,
              COALESCE(SUM((payload->>'amount')::bigint), 0)::bigint AS refund_sum
       FROM support_events
       WHERE action = 'refund' AND created_at > now() - ($1 || ' days')::interval`,
      [String(window)],
    );

    return {
      window_days: window,
      active,
      created_in_window: Number(v.created_in_window || 0),
      resolved_in_window: Number(v.resolved_in_window || 0),
      ai_only_in_window: Number(v.ai_only_in_window || 0),
      avg_first_owner_reply_seconds: avgSec,
      refund_count: Number(ref.rows[0]?.refund_count || 0),
      refund_sum: Number(ref.rows[0]?.refund_sum || 0),
    };
  }

  async countActiveTickets(signal?: AbortSignal): Promise<{ escalated: number; owner_handling: number; ai_handling: number }> {
    const r = await this.pg.query(
      `SELECT status, count(*)::int AS n FROM support_tickets
       WHERE status IN ('escalated','owner_handling','ai_handling') GROUP BY status`,
      [],
      signal,
    );
    const out: any = { escalated: 0, owner_handling: 0, ai_handling: 0 };
    r.rows.forEach((row: any) => { out[row.status] = row.n; });
    return out;
  }

  async countOverdueTickets(signal?: AbortSignal): Promise<number> {
    const r = await this.pg.query(
      `SELECT count(*)::int AS n FROM support_tickets
       WHERE status IN ('escalated','owner_handling')
         AND first_owner_reply_at IS NULL
         AND first_response_due_at < now()`,
      [],
      signal,
    );
    return r.rows[0]?.n || 0;
  }

  async setStatusFromTelegram(ticketId: string, telegramUserId: string, status: string, linkeonUserId?: string) {
    const allowed = ['resolved', 'closed', 'owner_handling', 'ai_handling'];
    if (!allowed.includes(status)) throw new BadRequestException('invalid status');
    const actorId = linkeonUserId || `tg:${telegramUserId}`;
    const client = await this.pg.getClient();
    let transactionOpen = false;
    let destroyClient = false;
    try {
      await client.query('BEGIN');
      transactionOpen = true;
      const current = await client.query(
        `SELECT status FROM support_tickets WHERE id = $1 FOR UPDATE`,
        [ticketId],
      );
      if (!current.rows[0]) {
        await client.query('ROLLBACK');
        transactionOpen = false;
        return;
      }
      if (current.rows[0].status !== status) {
        await client.query(
          `UPDATE support_tickets
             SET status = $1,
                 resolved_at = CASE WHEN $1 IN ('resolved','closed') THEN now() ELSE NULL END,
                 updated_at = now()
             WHERE id = $2`,
          [status, ticketId],
        );
        await client.query(
          `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
           VALUES ($1, 'owner', $2, 'status_change', $3)`,
          [ticketId, actorId, JSON.stringify({ status, via: 'telegram', telegramUserId })],
        );
      }
      await client.query('COMMIT');
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
      }
      throw error;
    } finally {
      client.release(destroyClient);
    }
  }

  /**
   * Возврат токенов рукой владельца — сразу на баланс.
   *
   * Потолки `LIMITS.REFUND_MAX_*` ограничивают МОДЕЛЬ: всё, что больше, ИИ
   * обязан эскалировать владельцу. А у владельца до 14.11.2026 нечем было
   * вернуть — оставались купоны, которые человек должен сам найти и
   * погасить. За плохую работу платформы человек не должен делать ничего:
   * возврат приходит сам, как пополнение.
   *
   * Начисляем через `add_user_tokens`, а не UPDATE: иначе возврата не будет
   * видно в истории пополнений.
   */
  async ownerRefund(ticketId: string, ownerId: string, amount: number, reason: string) {
    const sum = Math.floor(Number(amount));
    const why = String(reason || '').trim().slice(0, 500);
    if (!Number.isFinite(sum) || sum <= 0) throw new BadRequestException('amount must be positive');
    if (sum > LIMITS.OWNER_REFUND_MAX) {
      throw new BadRequestException(`amount above owner cap (${LIMITS.OWNER_REFUND_MAX})`);
    }
    if (!why) throw new BadRequestException('reason required');

    const t = await this.pg.query('SELECT user_id FROM support_tickets WHERE id = $1', [ticketId]);
    const userId = t.rows[0]?.user_id;
    if (!userId) throw new NotFoundException('ticket not found');

    const client = await this.pg.getClient();
    let rolledBack = false;
    try {
      await client.query('BEGIN');
      // Тот же лок, что возьмёт процедура: по несуществующему пользователю
      // add_user_tokens отработает без ошибки и не тронет ни одной строки —
      // ответ был бы «успех», а баланс прежний.
      const exists = await client.query(
        'SELECT 1 FROM ai_profiles_consolidated WHERE user_id = $1 FOR UPDATE', [userId],
      );
      if (exists.rowCount === 0) {
        await client.query('ROLLBACK');
        rolledBack = true;
        throw new NotFoundException('user not found');
      }
      const upd = await client.query(
        `SELECT add_user_tokens($1, $2, 'refund', $3, $4::jsonb) AS res`,
        [userId, sum, 'Возврат от поддержки', JSON.stringify({ ticket_id: ticketId, reason: why, by: 'owner' })],
      );
      await client.query(
        'UPDATE ai_profiles_consolidated SET updated_at = now() WHERE user_id = $1', [userId],
      );
      await client.query(
        `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
         VALUES ($1, 'owner', $2, 'refund', $3::jsonb)`,
        [ticketId, ownerId, JSON.stringify({ amount: sum, reason: why })],
      );
      await client.query('COMMIT');
      const raw = upd.rows[0]?.res;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const balance = Number(parsed?.new_balance ?? 0);
      this.logger.log(`owner refund ${sum} (ticket ${ticketId})`);
      await this.insertMessage(
        ticketId, 'system', ownerId,
        refundNotice(sum, balance),
        { refund: true, amount: sum, by: 'owner' }, true,
      );
      return { ok: true, amount: sum, new_balance: balance };
    } catch (e: any) {
      if (!rolledBack) {
        try { await client.query('ROLLBACK'); } catch { /* уже закрыт */ }
      }
      if (e instanceof NotFoundException) throw e;
      this.logger.error(`owner refund failed: ${e.message}`);
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Убрать сообщение поддержки из переписки.
   *
   * Только своё — реплику владельца, ИИ или системную. Сообщение человека
   * не удаляем: это его слова, и по ним потом разбираются.
   *
   * В журнал пишем id и кто автор, но НЕ текст: удаляют обычно как раз то,
   * чего в переписке быть не должно (попавший не туда код, лишние данные), —
   * копия в журнале свела бы удаление на нет.
   */
  async deleteMessage(ticketId: string, ownerId: string, messageId: string) {
    const r = await this.pg.query(
      'SELECT sender_type FROM support_messages WHERE id = $1 AND ticket_id = $2',
      [messageId, ticketId],
    );
    const row = r.rows[0];
    if (!row) throw new NotFoundException('message not found');
    if (row.sender_type === 'user') throw new BadRequestException('user message cannot be deleted');
    await this.pg.query('DELETE FROM support_messages WHERE id = $1', [messageId]);
    await this.pg.query(
      `INSERT INTO support_events (ticket_id, actor_type, actor_id, action, payload)
       VALUES ($1, 'owner', $2, 'message_deleted', $3::jsonb)`,
      [ticketId, ownerId, JSON.stringify({ message_id: messageId, sender_type: row.sender_type })],
    );
    return { ok: true };
  }

  async insertMessage(
    ticketId: string, senderType: SenderType, senderId: string | null,
    content: string, metadata: any = null, visibleToUser = true, db: any = this.pg,
  ): Promise<SupportMessageRow> {
    const r = await db.query(
      `INSERT INTO support_messages (ticket_id, sender_type, sender_id, content, metadata, visible_to_user)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING *`,
      [ticketId, senderType, senderId, content, metadata ? JSON.stringify(metadata) : null, visibleToUser],
    );
    await db.query(
      `UPDATE support_tickets SET last_message_at = now(), updated_at = now() WHERE id = $1`,
      [ticketId],
    );
    return r.rows[0];
  }
}
