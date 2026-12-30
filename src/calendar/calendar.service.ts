import { Injectable, Logger, Optional } from '@nestjs/common';
import axios from 'axios';
import { createHash } from 'crypto';
import { PgService } from '../common/services/pg.service';
import { ClaudeCliService } from '../common/services/claude-cli.service';
import { YandexCalDavConnector } from './caldav';
import { CalEvent, CalendarCreds, FailedSource, PendingReminder, ProposedEvent, ProposedTask, SourceAction, SourceTrouble, StoredRecord, Task } from './calendar.types';
import { fetchCalendarEvents, ICS_FETCH_POLICY, ICS_MAX_BYTES } from '../trip/calendar'; // read-only ICS sources (T6)
import { assertPublicUrl, isUnsafeUrlError, safeGet } from '../common/net/safe-fetch';
import { encryptSecret, decryptSecret } from './crypto';
import { ExchangeEwsConnector, ExchangeCreds, EXCHANGE_URL_POLICY } from './exchange';
import { expandOccurrences, Recurrence } from './recurrence';
import { DEFAULT_TZ, instantToLocal, localToInstant, offsetIso, wallClock } from '../common/timezone';
import { TimezoneService } from '../common/services/timezone.service';
import type { ProposalEdits } from './proposal-accept';
import { LinkeonTasksService } from './linkeon-tasks.service';
import { LinkeonEventsService } from './linkeon-events.service';
import { RemindersService } from './reminders.service';
import { stableUuid } from './stable-id';
import { TalerIdStoreService } from '../talerid/talerid-store.service';
import { TalerIdCalendarConnector } from '../talerid/talerid-calendar.connector';

/**
 * Ответ многоходового quick-add (дизайн 2026-08-21-voice-clarify-dialog):
 * created — создано; clarify — не хватает обязательного, задаём вопрос; chat — не команда добавления;
 * error — сбой разбора. `ok/title/whenText/datetime/kind` оставлены для обратной совместимости со
 * старым реле-провайдером (читает их на created), новый клиент смотрит `status`.
 */
export type QuickAddResponse = {
  status: 'created' | 'clarify' | 'chat' | 'error';
  question?: string;
  ok?: boolean;
  title?: string;
  whenText?: string;
  datetime?: string;
  kind?: string;
  error?: string;
};

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Длительность события по умолчанию, когда человек её не назвал (owner 11.10.2026). */
const DEFAULT_EVENT_MIN = 60;
/** Час дела, когда его не назвали: не полночь, иначе дело просрочено с начала суток. */
const DEFAULT_TASK_TIME = '09:00';

/** id предложения: одинаковый у одинаковых вызовов в одну десятисекундку (saveProposal). */
function proposalId(userId: string, eventJson: string, kind: string): string {
  return stableUuid(userId, kind, String(Math.floor(Date.now() / 10_000)), eventJson);
}

/** Дни недели в порядке недели и их имена в дательном: «по понедельникам и четвергам». */
const WEEK_ORDER = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const WEEK_NAMES: Record<string, string> = {
  MO: 'понедельникам', TU: 'вторникам', WE: 'средам', TH: 'четвергам',
  FR: 'пятницам', SA: 'субботам', SU: 'воскресеньям',
};

/** Форма существительного при числе: 2–4 — одна, 5+ — другая (11–14 всегда вторая). */
function plural(n: number, few: string, many: string): string {
  const tens = n % 100;
  const unit = n % 10;
  return unit >= 2 && unit <= 4 && !(tens >= 12 && tens <= 14) ? few : many;
}

/** Начало периода по местному времени: одна дата → 00:00 этого дня в поясе tz. */
export function parseLocalStart(s: string, tz: string = DEFAULT_TZ): Date {
  return localToInstant(DATE_ONLY_RE.test(s) ? `${s}T00:00:00` : s, tz);
}
/** Конец периода: одна дата включает ВЕСЬ день → 00:00 следующего (окно listEvents полуоткрытое
 *  [start, end)); дата со временем берётся как есть. Следующий день — по календарю, а не +24 часа:
 *  в сутках перевода часов их 23 или 25. */
export function parseLocalEnd(s: string, tz: string = DEFAULT_TZ): Date {
  if (!DATE_ONLY_RE.test(s)) return localToInstant(s, tz);
  const [y, m, d] = s.split('-').map(Number);
  return localToInstant(`${new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)}T00:00:00`, tz);
}

/** Pure overlap check: does a proposed event (местное время + duration) intersect an existing CalEvent? */
export function overlaps(p: ProposedEvent, existing: CalEvent, durationMin = 60, tz: string = DEFAULT_TZ): boolean {
  const ps = localToInstant(p.datetime, tz).getTime();
  const pe = ps + (p.durationMin ?? durationMin) * 60_000;
  const es = new Date(existing.at).getTime();
  const ee = existing.end ? new Date(existing.end).getTime() : es + 60 * 60_000;
  return ps < ee && es < pe;
}

/**
 * Один или несколько подысточников календаря не ответили. `sources` — ИМЕНА для человека
 * («Рабочий Outlook», а не «Календарь»: он должен понять, что именно чинить), `partial` —
 * то, что успели отдать остальные.
 *
 * ⚠️ Почему ошибка, а не тихий `[]`. 28.12.2026 владелец пропустил два совещания: упавший
 * Outlook и пустой календарь выглядели на экране ОДИНАКОВО. Заслон на этот случай в
 * `TripService` уже стоял (урок 11.10.2026 про TalerID 429), но календарь был единственным
 * источником, который не умел падать, — и заслон его не видел. Решение «показать то, что
 * дошло» принимает тот, кто рисует экран; знать о сбое он обязан.
 */
export class CalendarSourcesUnavailable extends Error {
  constructor(readonly details: FailedSource[], readonly partial: CalEvent[], cause?: unknown) {
    super(`календарь: не ответили ${details.map((d) => d.name).join(', ')}: ${(cause as any)?.message || cause}`);
    this.name = 'CalendarSourcesUnavailable';
  }

  /** Только имена — то, что установленный лаунчер уже умеет показывать. Единственный
   *  источник правды здесь `details`: два независимых списка однажды разъехались бы. */
  get sources(): string[] {
    return this.details.map((d) => d.name);
  }
}

/**
 * Что случилось с источником. Читаем РАЗОБРАННУЮ причину (её кладёт тот, кто ходил в
 * сеть и видел код ответа), затем числовой код, если он есть на ошибке. По тексту
 * сообщения не гадаем: догадка по чужой строке — способ однажды назвать чужой отказ
 * своим и отправить человека чинить исправное.
 */
export function troubleOf(e: any): SourceTrouble {
  const named = e?.trouble;
  if (named === 'auth' || named === 'unreachable' || named === 'rate_limited') return named;
  const status = [e?.httpStatus, e?.status, e?.statusCode].find((v) => typeof v === 'number');
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  return 'unknown';
}

/**
 * ⚠️ Что человек может сделать САМ — и только это. Нас не пустили в его календарь —
 * он войдёт заново; ссылка на календарь умерла — он даст новую. Всё остальное (наш
 * лимит, чужой сервер, непонятная причина) — не его работа, и предлагать её значит
 * выдать ложное задание.
 */
export function actionFor(kind: string, trouble: SourceTrouble): SourceAction {
  if (trouble === 'auth' && (kind === 'exchange' || kind === 'caldav')) return 'signin';
  if (trouble === 'unreachable' && kind === 'ics') return 'relink';
  return 'none';
}

@Injectable()
export class CalendarService {
  private readonly logger = new Logger(CalendarService.name);
  private readonly connector = new YandexCalDavConnector();
  private readonly exchange = new ExchangeEwsConnector();
  /** cache-bust hook set by TripService so an optimistic write refreshes the co-pilot surface. */
  onWrite?: (userId: string) => void;

  constructor(
    private readonly pg: PgService,
    private readonly talerIdStore: TalerIdStoreService,
    private readonly talerIdConnector: TalerIdCalendarConnector,
    private readonly linkeonTasks: LinkeonTasksService,
    @Optional() private readonly claudeCli?: ClaudeCliService,
    // Последним и @Optional: спеки собирают сервис позиционно. Без него — DEFAULT_TZ.
    @Optional() private readonly timezones?: TimezoneService,
    @Optional() private readonly linkeonEvents?: LinkeonEventsService,
    @Optional() private readonly reminders?: RemindersService,
  ) {}

  /** Пояс человека: в нём он называет время, в нём же записываем и показываем. */
  private async tz(userId: string): Promise<string> {
    return (await this.timezones?.forUser(userId))?.tz ?? DEFAULT_TZ;
  }

  /**
   * Строгая проверка живости аккаунта (Task 9, удаление аккаунтов): один
   * SELECT state FROM user_id до любых кредов/внешних вызовов. Нет строки или
   * state не 'active' — аккаунт считаем удалённым и fail-closed не пускаем:
   * удалённый аккаунт не должен ни читать чужие календари, ни писать в них,
   * ни переподключаться. Отрицательный результат не кешируем — между вызовами
   * возможна reactivation.
   */
  private async assertActive(userId: string): Promise<boolean> {
    const r = await this.pg.query(
      `SELECT state FROM user_id WHERE internal_id=$1 LIMIT 1`,
      [userId],
    );
    return r.rows[0]?.state === 'active';
  }

  /** Сообщение забора: не раскрываем причину (удалён/заблокирован/нет строки). */
  private static readonly INACTIVE_ERROR = 'Аккаунт неактивен';

  /**
   * Best-effort "is TalerID the connected ecosystem for this user" check. Wrapped defensively —
   * a store failure must never break the (Yandex) calendar path, it just means we treat the user
   * as TalerID-not-connected for this call.
   */
  private async talerIdConnected(userId: string): Promise<boolean> {
    try {
      // Забор до обращения к стору: удалённый аккаунт не «подключён» ни к чему.
      if (!(await this.assertActive(userId))) return false;
      const conn = await this.talerIdStore.getConnection(userId);
      return conn?.status === 'connected';
    } catch (e: any) {
      this.logger.error(`talerid getConnection failed: ${e.message}`);
      return false;
    }
  }

  async ensureTable(): Promise<void> {
    await this.pg.query(
      `CREATE TABLE IF NOT EXISTS calendar_connections (
         user_id TEXT NOT NULL, provider TEXT NOT NULL, base_url TEXT NOT NULL,
         username TEXT NOT NULL, secret_enc TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT true,
         PRIMARY KEY (user_id, provider))`,
    );
    await this.pg.query(`ALTER TABLE calendar_connections ADD COLUMN IF NOT EXISTS collection_url TEXT`);
    await this.pg.query(`ALTER TABLE calendar_connections ADD COLUMN IF NOT EXISTS todo_collection_url TEXT`);
    await this.pg.query(
      `CREATE TABLE IF NOT EXISTS calendar_proposals (
         id UUID PRIMARY KEY,
         user_id TEXT NOT NULL,
         event JSONB NOT NULL,
         connected BOOLEAN NOT NULL,
         conflicts JSONB NOT NULL DEFAULT '[]'::jsonb,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    // kind = 'event' | 'task' — which surface the proposal targets ("Мои дела" vs the calendar).
    // Default 'event' preserves the pre-T4 behaviour for already-stored proposals.
    await this.pg.query(`ALTER TABLE calendar_proposals ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'event'`);
    // status = pending | accepted | dismissed [a5131311]: чтобы лаунчер показывал НЕзакрытые
    // предложения агента и мог их принять/отклонить. Дефолт 'pending'; старые строки не всплывут
    // из-за окна свежести в listPendingProposals (не бэкфиллим — окно решает).
    await this.pg.query(`ALTER TABLE calendar_proposals ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'`);
    // Карточка в Telegram: метка хода, когда и каким сообщением ушла. ALTER — только если колонок
    // нет: ADD COLUMN IF NOT EXISTS берёт ACCESS EXCLUSIVE ещё до проверки, на каждом старте
    // (подробно — src/video/migrations/005_video_jobs_chat_turn.sql).
    await this.pg.query(
      `DO $$
       BEGIN
         PERFORM pg_advisory_xact_lock(hashtext('calendar/proposal_cards'));
         PERFORM set_config('lock_timeout', '5s', true);
         IF NOT EXISTS (
           SELECT 1 FROM pg_attribute
            WHERE attrelid = 'calendar_proposals'::regclass AND attname = 'tg_message_id' AND NOT attisdropped
         ) THEN
           ALTER TABLE calendar_proposals
             ADD COLUMN IF NOT EXISTS chat_turn_id uuid,
             ADD COLUMN IF NOT EXISTS tg_sent_at timestamptz,
             ADD COLUMN IF NOT EXISTS tg_chat_id bigint,
             ADD COLUMN IF NOT EXISTS tg_message_id bigint;
         END IF;
       END
       $$`,
    );
  }

  /**
   * Pending-предложения событий для витрины лаунчера [a5131311]. Окно свежести 2 дня — старые
   * (доредизайновые) предложения не всплывают; только kind='event' (их можно «добавить в календарь»).
   */
  async listPendingProposals(userId: string): Promise<{ id: string; event: ProposedEvent; kind: string }[]> {
    const r = await this.pg.query(
      `SELECT id, event, kind FROM calendar_proposals
       WHERE user_id = $1 AND status = 'pending' AND kind = 'event'
         AND created_at > now() - interval '2 days'
       ORDER BY created_at ASC`,
      [userId],
    );
    // Показываем только предложения на БУДУЩЕЕ: предложение «поставить встречу вчера» для уже
    // сделанного дела висело и путало owner'а. Прошедший datetime → предложение неактуально.
    const now = Date.now();
    const tz = r.rows.length ? await this.tz(userId) : DEFAULT_TZ;
    return r.rows
      .map((row) => ({ id: row.id, event: row.event as ProposedEvent, kind: row.kind }))
      .filter((p) => {
        const dt = p.event?.datetime;
        if (!dt) return true; // без времени (напр. dates-серия) — не отбрасываем
        const t = localToInstant(dt, tz).getTime();
        return Number.isNaN(t) || t >= now - 60 * 60_000; // грейс час: «идёт сейчас» ещё показываем
      });
  }

  /**
   * Перевести pending→status. Возвращает true, только если РЕАЛЬНО флипнули pending-строку
   * (rowCount>0). Идемпотентность приёма предложения строится на этом: второй accept того же id
   * вернёт false → вызывающий не создаёт второе событие (см. proposal-accept.ts).
   * edits — правки из карточки: ложатся в событие тем же UPDATE, поэтому запись и показ
   * карточки видят одно и то же. Новая дата у одиночного предложения снимает набор `dates`
   * из одной даты и повтор на один раз: иначе запись взяла бы прежнюю дату. Настоящий повтор
   * («пить воду каждый день», ни одного или много вхождений) остаётся.
   */
  async setProposalStatus(
    userId: string, id: string, status: 'accepted' | 'dismissed', edits: ProposalEdits = {},
  ): Promise<boolean> {
    const { kind, ...event } = edits;
    let moved = false;
    if ('datetime' in event) {
      const cur = await this.pg.query(`SELECT event FROM calendar_proposals WHERE id = $1 AND user_id = $2`, [id, userId]);
      moved = !!cur.rows[0] && expandOccurrences(cur.rows[0].event).length === 1;
    }
    const r = await this.pg.query(
      `UPDATE calendar_proposals
          SET status = $3, kind = COALESCE($5, kind),
              event = (CASE WHEN $6 THEN event - 'dates' - 'recurrence' ELSE event END) || $4::jsonb
        WHERE id = $1 AND user_id = $2 AND status = 'pending'`,
      [id, userId, status, JSON.stringify(event), kind ?? null, moved],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Откат accepted→pending, если запись события в календарь провалилась (не теряем предложение). */
  async revertProposalToPending(userId: string, id: string): Promise<void> {
    await this.pg.query(
      `UPDATE calendar_proposals SET status = 'pending' WHERE id = $1 AND user_id = $2 AND status = 'accepted'`,
      [id, userId],
    );
  }

  /**
   * Persist a proposal so the MCP-bridge (agent) path can be surfaced to chat via
   * [CALENDAR_PROPOSAL:<id>] marker. Anti-dupe: if an identical (same user, same event JSON)
   * proposal was already saved in the last 10s — e.g. an agent re-emitting the tool call — return
   * that existing id instead of INSERTing a second row (avoids duplicate cards for one request).
   * Параллельные вызовы друг друга SELECT-ом не видят — их сводит id: он вычислен из владельца,
   * события и десятисекундки, и второй INSERT молча уступает.
   */
  async saveProposal(
    userId: string,
    event: ProposedEvent,
    connected: boolean,
    conflicts: { title: string; at: string }[],
    kind: 'event' | 'task' = 'event',
    /** Метка хода Telegram (подпись токена): по ней ход находит свои карточки. */
    chatTurnId: string | null = null,
  ): Promise<string> {
    const eventJson = JSON.stringify(event);
    const dupe = await this.pg.query(
      `SELECT id FROM calendar_proposals WHERE user_id=$1 AND created_at > now() - interval '10 seconds' AND event = $2::jsonb AND kind = $3 LIMIT 1`,
      [userId, eventJson, kind],
    );
    if (dupe.rows[0]) return dupe.rows[0].id;
    const id = proposalId(userId, eventJson, kind);
    await this.pg.query(
      `INSERT INTO calendar_proposals (id, user_id, event, connected, conflicts, kind, chat_turn_id) VALUES ($1,$2,$3::jsonb,$4,$5::jsonb,$6,$7)
       ON CONFLICT (id) DO NOTHING`,
      [id, userId, eventJson, connected, JSON.stringify(conflicts), kind, chatTurnId],
    );
    return id;
  }

  /** Дойдёт ли напоминание до человека (RemindersService.hasChannel). */
  async canRemind(userId: string): Promise<boolean> {
    return this.reminders ? this.reminders.hasChannel(userId) : true;
  }

  async getProposal(
    userId: string,
    id: string,
  ): Promise<{
    event: ProposedEvent;
    connected: boolean;
    conflicts: { title: string; at: string }[];
    kind: 'event' | 'task';
    /** pending | accepted | dismissed — карточка показывает итог и после перезагрузки. */
    status: string;
    /** Пояс человека: в нём показывать моменты (пересечения). */
    timezone: string;
    occurrenceCount: number;
    firstAt?: string;
    lastAt?: string;
  } | null> {
    const r = await this.pg.query(`SELECT event, connected, conflicts, kind, status FROM calendar_proposals WHERE id = $1 AND user_id = $2`, [id, userId]);
    const row = r.rows[0];
    if (!row) return null;
    const occ = expandOccurrences(row.event);
    return {
      event: row.event,
      connected: row.connected,
      conflicts: row.conflicts,
      kind: row.kind,
      status: row.status,
      timezone: await this.tz(userId),
      occurrenceCount: occ.length,
      firstAt: occ[0],
      lastAt: occ[occ.length - 1],
    };
  }

  private async creds(userId: string): Promise<CalendarCreds | null> {
    // Забор до расшифровки секретов: удалённому аккаунту креды не выдаём.
    if (!(await this.assertActive(userId))) return null;
    const r = await this.pg.query(
      `SELECT base_url, username, secret_enc, collection_url, todo_collection_url FROM calendar_connections WHERE user_id=$1 AND enabled=true AND provider='yandex' LIMIT 1`,
      [userId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      baseUrl: row.base_url,
      username: row.username,
      appPassword: decryptSecret(row.secret_enc),
      collectionUrl: row.collection_url || undefined,
      taskCollectionUrl: row.todo_collection_url || undefined,
      tz: await this.tz(userId),
    };
  }

  async getStatus(userId: string): Promise<{ connected: boolean; provider?: string; username?: string; canReenable?: boolean; exchange?: { connected: boolean; username?: string; server?: string }; talerid?: { connected: boolean } }> {
    const active = await this.pg.query(
      `SELECT provider, username FROM calendar_connections WHERE user_id=$1 AND enabled=true AND provider='yandex' LIMIT 1`,
      [userId],
    );
    // Exchange (рабочий Outlook по EWS) — отдельным полем, параллельно CalDAV-яндексу.
    const ex = await this.pg.query(
      `SELECT username, enabled, base_url FROM calendar_connections WHERE user_id=$1 AND provider='exchange' LIMIT 1`,
      [userId],
    );
    const exchange = ex.rows[0]?.enabled
      // Адрес и логин отдаём, чтобы экран починки не заставлял вспоминать их заново:
      // у человека истёк пароль — пусть печатает пароль, а не адрес своего же сервера.
      ? { connected: true, username: ex.rows[0].username, server: ex.rows[0].base_url }
      : { connected: false };
    // Taler ID — тоже календарь: события из карточек идут в него первым (createEvent).
    const talerid = { connected: await this.talerIdConnected(userId) };
    if (active.rows[0]) return { connected: true, provider: active.rows[0].provider, username: active.rows[0].username, exchange, talerid };
    // Отключено, но креды сохранены → предложим переподключить в один тап (без повторного ввода пароля).
    const stored = await this.pg.query(
      `SELECT provider, username FROM calendar_connections WHERE user_id=$1 AND secret_enc IS NOT NULL AND provider='yandex' LIMIT 1`,
      [userId],
    );
    if (stored.rows[0]) return { connected: false, canReenable: true, provider: stored.rows[0].provider, username: stored.rows[0].username, exchange, talerid };
    return { connected: false, exchange, talerid };
  }

  /** Переподключить сохранённое (отключённое) подключение: проверяем сохранённый пароль приложения
   *  и, если он ещё годен, снова включаем — без повторного ввода. Устарел → просим ввести заново. */
  async reconnect(userId: string): Promise<{ ok: boolean; error?: string }> {
    if (!(await this.assertActive(userId))) return { ok: false, error: CalendarService.INACTIVE_ERROR };
    const row = (await this.pg.query(
      `SELECT provider, base_url, username, secret_enc FROM calendar_connections WHERE user_id=$1 AND secret_enc IS NOT NULL AND provider='yandex' ORDER BY enabled DESC LIMIT 1`,
      [userId],
    )).rows[0];
    if (!row) return { ok: false, error: 'Нет сохранённого подключения' };
    const ok = await this.connector.test({ baseUrl: row.base_url, username: row.username, appPassword: decryptSecret(row.secret_enc) });
    if (!ok) return { ok: false, error: 'Сохранённый пароль больше не подходит — подключи заново по логину и паролю' };
    await this.pg.query(`UPDATE calendar_connections SET enabled=true WHERE user_id=$1 AND provider=$2`, [userId, row.provider]);
    this.onWrite?.(userId); // переподключение меняет co-pilot view — сбрасываем кэш
    return { ok: true };
  }

  async connect(userId: string, provider: string, username: string, appPassword: string): Promise<{ ok: boolean; error?: string }> {
    if (!(await this.assertActive(userId))) return { ok: false, error: CalendarService.INACTIVE_ERROR };
    // Review I-1: provider приходит из тела запроса и попадает в PK строки
    // подключения, а затем в resourceKey/payload deletion-задач. Произвольная
    // строка ('Yandex 360', 'yandex ', 200 символов) отравила бы calendar_connections
    // и сломала sanitizer при планировании удаления — аккаунт завис бы в вечном
    // warn-цикле. baseUrl ниже всё равно захардкожен под Яндекс, поэтому whitelist
    // из одного элемента; невалидный provider — существующая ошибка подключения,
    // БЕЗ записи строки и внешних вызовов.
    if (provider !== 'yandex') {
      return { ok: false, error: 'Не удалось подключиться — проверь логин и пароль приложения' };
    }
    const baseUrl = 'https://caldav.yandex.ru'; // provider→baseUrl map; yandex only for now
    username = (username || '').trim();
    // Яндекс ПОКАЗЫВАЕТ пароль приложения группами через пробелы («xxxx xxxx xxxx xxxx»), но сам
    // пароль — 16 символов без пробелов. Если ввести как показано, Basic-auth уходит с пробелами
    // → 401 на «правильном» пароле. Убираем ВСЕ пробелы (app-пароли Яндекса/Google их не содержат).
    appPassword = (appPassword || '').replace(/\s+/g, '');
    const ok = await this.connector.test({ baseUrl, username, appPassword });
    if (!ok) return { ok: false, error: 'Не удалось подключиться — проверь логин и пароль приложения' };
    const collectionUrl = await this.connector.discoverCollection({ baseUrl, username, appPassword });
    if (!collectionUrl) return { ok: false, error: 'Не нашёл календарь для записи' };
    // Task (VTODO) collection is best-effort: not every account has a "Мои дела" list, and its
    // absence must not block connecting the calendar itself — tasks just stay unavailable.
    const todoCollectionUrl = await this.connector.discoverTaskCollection({ baseUrl, username, appPassword });
    await this.pg.query(
      `INSERT INTO calendar_connections (user_id, provider, base_url, username, secret_enc, enabled, collection_url, todo_collection_url)
       VALUES ($1,$2,$3,$4,$5,true,$6,$7)
       ON CONFLICT (user_id, provider) DO UPDATE SET base_url=EXCLUDED.base_url, username=EXCLUDED.username, secret_enc=EXCLUDED.secret_enc, enabled=true, collection_url=EXCLUDED.collection_url, todo_collection_url=EXCLUDED.todo_collection_url`,
      [userId, provider, baseUrl, username, encryptSecret(appPassword), collectionUrl, todoCollectionUrl],
    );
    this.onWrite?.(userId); // connecting changes what listEvents returns — bust the co-pilot cache
    return { ok: true };
  }

  async disconnect(userId: string): Promise<void> {
    await this.pg.query(`UPDATE calendar_connections SET enabled=false WHERE user_id=$1 AND provider='yandex'`, [userId]);
    this.onWrite?.(userId); // disconnecting also changes the co-pilot view — bust the cache
  }

  // ---- Exchange (рабочий Outlook по EWS/NTLM), read-only ----

  private async exchangeCreds(userId: string): Promise<ExchangeCreds | null> {
    if (!(await this.assertActive(userId))) return null;
    const row = (await this.pg.query(
      `SELECT base_url, username, secret_enc FROM calendar_connections WHERE user_id=$1 AND provider='exchange' AND enabled=true LIMIT 1`,
      [userId],
    )).rows[0];
    if (!row) return null;
    return { server: row.base_url, username: row.username, password: decryptSecret(row.secret_enc) };
  }

  /** Подключить рабочий Exchange по EWS: NTLM username = login@domain, пароль хранится шифрованно.
   *  Проверяем кредами реальный запрос, иначе «подключим» неработающее. */
  async connectExchange(userId: string, server: string, domain: string, login: string, password: string): Promise<{ ok: boolean; error?: string }> {
    if (!(await this.assertActive(userId))) return { ok: false, error: CalendarService.INACTIVE_ERROR };
    server = (server || 'mail.clearwayintegration.com').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    domain = (domain || '').trim();
    login = (login || '').trim();
    if (!server || !login || !password) return { ok: false, error: 'Нужны сервер, логин и пароль' };
    // Адрес во внутреннюю сеть exchange.test() и так не пропустит, но ответит
    // «проверь логин и пароль» — а дело не в них. Называем причину прямо.
    try {
      await assertPublicUrl(`https://${server}/`, EXCHANGE_URL_POLICY);
    } catch (e: any) {
      if (isUnsafeUrlError(e)) return { ok: false, error: `Адрес сервера не подходит: ${e.message.replace(/^ссылка не принята: /, '')}` };
      // DNS и прочие сетевые сбои покажет test() ниже тем же путём, что и раньше.
    }
    const username = domain ? `${login}@${domain}` : login;
    const ok = await this.exchange.test({ server, username, password });
    if (!ok) return { ok: false, error: 'Не удалось войти — проверь домен, логин и пароль' };
    await this.pg.query(
      `INSERT INTO calendar_connections (user_id, provider, base_url, username, secret_enc, enabled)
       VALUES ($1,'exchange',$2,$3,$4,true)
       ON CONFLICT (user_id, provider) DO UPDATE SET base_url=EXCLUDED.base_url, username=EXCLUDED.username, secret_enc=EXCLUDED.secret_enc, enabled=true`,
      [userId, server, username, encryptSecret(password)],
    );
    this.onWrite?.(userId);
    return { ok: true };
  }

  async disconnectExchange(userId: string): Promise<void> {
    await this.pg.query(`UPDATE calendar_connections SET enabled=false WHERE user_id=$1 AND provider='exchange'`, [userId]);
    this.onWrite?.(userId);
  }

  // ---- Read-only календари по ссылке (ICS): Outlook «Опубликовать календарь», Google, iCloud и т.п.
  //      Хранятся в trip_calendars (PK user_id+kind), читаются в listEvents → co-pilot. ----

  async listIcs(userId: string): Promise<Array<{ kind: string; url: string; enabled: boolean }>> {
    const r = await this.pg.query(
      `SELECT kind, url, enabled FROM trip_calendars WHERE user_id=$1 ORDER BY kind`,
      [userId],
    );
    return r.rows;
  }

  /** Добавить/обновить ICS-источник по ссылке. Проверяем, что ссылка реально отдаёт iCalendar,
   *  иначе пользователь молча «подключит» пустоту. webcal:// → https://. */
  async addIcs(userId: string, kind: string, url: string): Promise<{ ok: boolean; error?: string }> {
    kind = (kind || 'outlook').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'outlook';
    let u = (url || '').trim();
    if (u.toLowerCase().startsWith('webcal://')) u = 'https://' + u.slice('webcal://'.length);
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'Нужна ссылка вида https://… (или webcal://…)' };
    // Ссылку ввёл человек, и сервер идёт по ней сам — только через safeGet:
    // внутренние адреса, редиректы на них и DNS rebinding отбиваются до запроса.
    // Отказ по безопасности называем прямо: «проверь адрес» тут не поможет.
    let text = '';
    try {
      const res = await safeGet(u, {
        ...ICS_FETCH_POLICY, timeoutMs: 8000, maxBytes: ICS_MAX_BYTES, responseType: 'text', validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) return { ok: false, error: `Ссылка недоступна (код ${res.status})` };
      text = res.data;
    } catch (e: any) {
      if (isUnsafeUrlError(e)) return { ok: false, error: `Ссылка не подходит: ${e.message.replace(/^ссылка не принята: /, '')}` };
      return { ok: false, error: 'Не удалось открыть ссылку — проверь адрес' };
    }
    if (!text.includes('BEGIN:VCALENDAR')) return { ok: false, error: 'По ссылке не календарь (нет данных iCalendar)' };
    await this.pg.query(
      `INSERT INTO trip_calendars (user_id, kind, url, enabled) VALUES ($1,$2,$3,true)
       ON CONFLICT (user_id, kind) DO UPDATE SET url=EXCLUDED.url, enabled=true`,
      [userId, kind, u],
    );
    this.onWrite?.(userId); // новый источник меняет co-pilot view — сбрасываем кэш
    return { ok: true };
  }

  async removeIcs(userId: string, kind: string): Promise<void> {
    await this.pg.query(`DELETE FROM trip_calendars WHERE user_id=$1 AND kind=$2`, [userId, kind]);
    this.onWrite?.(userId);
  }

  /**
   * All events in [start,end): the CalDAV connection (live) + read-only ICS sources
   * (trip_calendars) + TalerID (if connected). This union is what feeds the co-pilot
   * (TripService reads via this method), so a connected TalerID account automatically
   * flows into the co-pilot surface with no trip.service changes needed.
   * No cross-source dedup (out of scope — plan §10.5, simple union).
   */
  async listEvents(userId: string, start: Date, end: Date): Promise<CalEvent[]> {
    // Удалённый аккаунт не читает внешние календари (co-pilot для него мёртв).
    if (!(await this.assertActive(userId))) return [];
    const out: CalEvent[] = [];
    const failed: FailedSource[] = [];
    let lastErr: unknown;
    // Каждый подысточник — под своим ИМЕНЕМ: упавший попадает в `failed` и доезжает до
    // экрана, а не растворяется. Поиск кредов тоже внутри: сбой расшифровки секрета —
    // это сбой ИМЕННО этого источника, а не общая пустота.
    const run = async (kind: string, label: string, fn: () => Promise<CalEvent[]>): Promise<void> => {
      try {
        out.push(...(await fn()));
      } catch (e: any) {
        lastErr = e;
        const trouble = troubleOf(e);
        failed.push({ kind, name: label, trouble, action: actionFor(kind, trouble) });
        this.logger.error(`${label}: ${trouble}: ${e?.message || e}`);
      }
    };

    await run('caldav', 'Личный календарь', async () => {
      const creds = await this.creds(userId);
      return creds ? this.connector.listEvents(creds, start, end) : [];
    });
    await run('exchange', 'Рабочий Outlook', async () => {
      const exCreds = await this.exchangeCreds(userId);
      return exCreds ? this.exchange.listEvents(exCreds, start, end) : [];
    });
    await run('ics', 'Календарь по ссылке', async () => {
      const icsRows = await this.pg.query(`SELECT url, kind FROM trip_calendars WHERE user_id=$1 AND enabled=true`, [userId]);
      const sources = icsRows.rows.map((r: any) => ({ url: r.url, source: r.kind }));
      return sources.length ? fetchCalendarEvents(sources, start, end) : [];
    });
    await run('talerid', 'TalerID', async () => (
      (await this.talerIdConnected(userId)) ? this.talerIdConnector.listEvents(userId, start, end) : []
    ));
    // Встречи, которые Linkeon хранит сам (человек без подключённого календаря).
    await run('linkeon', 'Встречи Linkeon', async () => (await this.linkeonEvents?.list(userId, start, end)) ?? []);

    out.sort((a, b) => a.at.localeCompare(b.at));
    if (failed.length) throw new CalendarSourcesUnavailable(failed, out, lastErr);
    return out;
  }

  /**
   * Тот же союз событий, но best-effort: упавший источник не роняет операцию, человек
   * получает то, что дошло. Для вызывающих, которым НЕЧЕМ показать сбой, — проверка
   * конфликтов перед созданием события и выгрузка за период.
   */
  private async listEventsTolerant(userId: string, start: Date, end: Date): Promise<CalEvent[]> {
    try {
      return await this.listEvents(userId, start, end);
    } catch (e) {
      if (e instanceof CalendarSourcesUnavailable) return e.partial;
      throw e;
    }
  }

  /**
   * Assistant-facing read over a LOCAL date/datetime range (read_calendar tool). Accepts ISO-local
   * strings without timezone — a date "2026-08-10" or a datetime "2026-08-10T09:00:00" — interpreted
   * in the person's timezone. A date-only `to` is INCLUSIVE of that whole day. Returns the same
   * union as listEvents. Throws on an invalid/backwards range; the window is capped at 366 days.
   */
  async listEventsLocalRange(userId: string, fromLocal: string, toLocal: string): Promise<CalEvent[]> {
    const tz = await this.tz(userId);
    const start = parseLocalStart(fromLocal, tz);
    const end = parseLocalEnd(toLocal, tz);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) throw new Error('некорректные даты периода');
    if (end.getTime() <= start.getTime()) throw new Error('конец периода должен быть позже начала');
    if (end.getTime() - start.getTime() > 366 * 86_400_000) throw new Error('период слишком большой (максимум 366 дней)');
    return this.listEventsTolerant(userId, start, end);
  }

  /**
   * Series-aware conflict check: expand every occurrence (single datetime / recurrence / dates —
   * see expandOccurrences), then do ONE listEvents call spanning the whole range (earliest
   * occurrence -3h .. latest occurrence + duration + 3h) rather than one round-trip per occurrence.
   * Each occurrence is then checked for overlap against every listed event; matches are merged and
   * deduped (by uid, falling back to title+at for uid-less sources).
   */
  async findConflicts(userId: string, event: ProposedEvent): Promise<CalEvent[]> {
    const occ = expandOccurrences(event);
    if (occ.length === 0) return [];
    const durationMin = event.durationMin ?? 60;
    const tz = await this.tz(userId);
    const occInstants = occ.map((o) => localToInstant(o, tz).getTime());
    const start = new Date(Math.min(...occInstants) - 3 * 60 * 60_000);
    const end = new Date(Math.max(...occInstants) + durationMin * 60_000 + 3 * 60 * 60_000);
    const events = await this.listEventsTolerant(userId, start, end);

    const seen = new Set<string>();
    const matches: CalEvent[] = [];
    for (const o of occ) {
      const proposedOcc: ProposedEvent = { ...event, datetime: o, recurrence: undefined, dates: undefined };
      for (const e of events) {
        if (!overlaps(proposedOcc, e, durationMin, tz)) continue;
        const key = e.uid ?? `${e.title}|${e.at}`;
        if (seen.has(key)) continue;
        seen.add(key);
        matches.push(e);
      }
    }
    return matches;
  }

  /**
   * Write-target routing (card flow): default is "TalerID if connected, else Yandex" — there is
   * no per-user target-pref column in this slice (plan §Task5 keeps it simple); if a future slice
   * needs an explicit choice when BOTH are connected, that preference would plug in right here.
   * Recurrence: Yandex keeps writing RRULE as before; TalerID has none, so its connector expands
   * the series into N single-event creates internally (see TalerIdCalendarConnector.createEvent).
   *
   * proposalId — запись по предложению: uid выводится из него, поэтому «Повторить» после сбоя не
   * создаёт вторую встречу. Календарь не подключён — такую встречу хранит Linkeon (`stored`), и
   * напоминает о ней он же; о встрече в подключённом календаре напомнит сам календарь.
   */
  async createEvent(
    userId: string,
    event: ProposedEvent,
    proposalId?: string,
  ): Promise<{ ok: boolean; created?: number; failed?: number; uids?: string[]; error?: string; stored?: StoredRecord[] }> {
    const uid = proposalId ? stableUuid(proposalId, 'event') : undefined;
    if (!(await this.assertActive(userId))) return { ok: false, error: 'Календарь не подключён' };
    if (await this.talerIdConnected(userId)) {
      try {
        const { created, failed, ids } = await this.talerIdConnector.createEvent(userId, event, await this.tz(userId), uid);
        if (created > 0) this.onWrite?.(userId); // optimistic: refresh co-pilot surface now
        // Mirror the Yandex shape: on total failure give the card UI something to show.
        return { ok: created > 0, created, failed, uids: ids, error: created > 0 ? undefined : 'Не удалось записать событие' };
      } catch (e: any) {
        this.logger.error(`talerid createEvent failed: ${e.message}`);
        return { ok: false, error: 'Не удалось записать событие' };
      }
    }

    const creds = await this.creds(userId);
    if (!creds && uid && this.linkeonEvents) {
      try {
        const tz = await this.tz(userId);
        // Набор дат — своя запись на каждую (как в Яндексе): отменяя одну, остальные не стираем.
        const items = event.dates?.length
          ? event.dates.slice(0, 100).map((d) => ({ uid: stableUuid(uid, d), event: { ...event, datetime: d, dates: undefined, recurrence: undefined } }))
          : [{ uid, event }];
        for (const it of items) await this.linkeonEvents.create(userId, it.event, tz, it.uid);
        this.onWrite?.(userId);
        return {
          ok: true, created: items.length, failed: 0, uids: items.map((it) => it.uid),
          stored: items.map((it) => ({ source: 'linkeon_event' as const, ...it })),
        };
      } catch (e: any) {
        this.logger.error(`linkeon createEvent failed: ${e.message}`);
        return { ok: false, error: 'Не удалось записать событие' };
      }
    }
    if (!creds) return { ok: false, error: 'Календарь не подключён' };
    try {
      const { created, failed, uids, error } = await this.connector.createEvent(creds, event, uid);
      if (created > 0) this.onWrite?.(userId); // optimistic: refresh co-pilot surface now
      return { ok: created > 0, created, failed, uids, error };
    } catch (e: any) {
      this.logger.error(`createEvent failed: ${e.message}`);
      return { ok: false, error: 'Не удалось записать событие' };
    }
  }

  /**
   * Удалить событие [удаление 2026-07-29]. Роутинг по source: 'talerid' → MCP delete_calendar_event,
   * иначе → CalDAV DELETE ресурса. ICS-источники (read-only) удалять нельзя → честная ошибка.
   * uid — из co-pilot events (talerid: ev.id; caldav: uid ресурса). Успех → бастим co-pilot-кэш.
   */
  async deleteEvent(userId: string, uid: string, source?: string): Promise<{ ok: boolean; error?: string }> {
    if (!uid) return { ok: false, error: 'Нет идентификатора события' };
    // Забор ДО роутинга по source: ветка 'talerid' идёт в connector напрямую,
    // минуя creds(), — без этой строки удалённый аккаунт стирал бы внешние
    // события через TalerID MCP.
    if (!(await this.assertActive(userId))) return { ok: false, error: 'Календарь не подключён' };
    if (source === 'talerid') {
      const r = await this.talerIdConnector.deleteEvent(userId, uid);
      if (r.ok) this.onWrite?.(userId);
      return r;
    }
    if (source === 'linkeon') {
      if (!(await this.linkeonEvents?.remove(userId, uid))) return { ok: false, error: 'Событие не найдено' };
      await this.reminders?.cancelByRef(userId, uid);
      this.onWrite?.(userId);
      return { ok: true };
    }
    if (source && source !== 'yandex') {
      // corp/ICS и прочие read-only источники — удалять нечем.
      return { ok: false, error: 'Это событие из внешнего календаря — удали его в источнике' };
    }
    const creds = await this.creds(userId);
    if (!creds) return { ok: false, error: 'Календарь не подключён' };
    const r = await this.connector.deleteEvent(creds, uid);
    if (r.ok) this.onWrite?.(userId);
    return r;
  }

  /**
   * Quick-add из свободной фразы [виджет-календарь]: «добавь ревью в календарь на 11:00» → событие
   * в календаре, БЕЗ карточки-предложения и без чата (лаунчер зовёт это через приложение-хранителя).
   * Одним фокусным вызовом Haiku 4.5 превращаем фразу в структурированное событие (та же форма, что
   * у агентского propose_calendar_event), затем createEvent/createTask и человекочитаемый whenText.
   */
  async quickAddFromText(
    userId: string,
    text: string,
    answers?: { q: string; a: string }[],
  ): Promise<QuickAddResponse> {
    const phrase = (text || '').trim();
    if (!phrase) return { status: 'error', error: 'Пустой запрос' };

    // Текущее местное время человека + СПРАВОЧНИК ДАТ на неделю вперёд. LLM плохо
    // считает «какое число будет в воскресенье» (путал день ±1) → даём таблицу дней недели с датами,
    // модель берёт date ОТТУДА, а не вычисляет.
    const now = new Date();
    const tz = await this.tz(userId);
    const localNow = wallClock(now, tz);
    const nowLocalIso = offsetIso(localNow.toISOString().slice(0, 19), tz);
    const dateRef = CalendarService.dateReference(localNow);
    // Многоходовость: исходная фраза + уже полученные уточнения. Сервер БЕЗ сессии — каждый ход
    // модель заново собирает слоты из всего накопленного (см. дизайн 2026-08-21-voice-clarify-dialog).
    const clarifyBlock = (answers && answers.length)
      ? `\nУточнения (вопрос → ответ), учитывай их наравне с фразой:\n` +
        answers.map((qa) => `- ${qa.q} → ${qa.a}`).join('\n') + '\n'
      : '';
    const prompt =
      `Ты парсер команд добавления в календарь/дела. Текущее локальное время пользователя: ` +
      `${nowLocalIso} (${tz}).\n` +
      `Справочник дат (бери date ОТСЮДА для относительных дней, НЕ вычисляй сам):\n${dateRef}\n` +
      `Верни СТРОГО JSON без пояснений:\n` +
      `{"intent":"add"|"chat","kind":"event"|"task","title":"...",` +
      `"date":"YYYY-MM-DD"|null,"time":"HH:MM"|null,"durationMin":<целое минут>|null,` +
      `"recurrence":{"freq":"daily"|"weekly","byDay":["MO","TU","WE","TH","FR","SA","SU"],"interval":1}|null,` +
      `"deadline":"YYYY-MM-DDTHH:MM:SS"|null}\n` +
      `Правила:\n` +
      `- intent=add — это команда что-то добавить/запланировать/напомнить. intent=chat — вопрос, ` +
      `болтовня, «что у меня в…», всё НЕ про добавление. При chat остальные поля можно null.\n` +
      `- СОБЫТИЕ (kind=event) — слот во времени (встреча, созвон, приём, поехать куда-то, дейлик).\n` +
      `- ДЕЛО (kind=task) — личное дело/намерение (купить, позвонить, сделать, отправить, сходить).\n` +
      `- date/time/durationMin заполняй ТОЛЬКО если это ЯВНО есть во фразе или уточнениях. ` +
      `НЕ ВЫДУМЫВАЙ время и длительность, если их не сказали → ставь null. Относительный день ` +
      `(«завтра», «в воскресенье», «в понедельник») → возьми соответствующую date ИЗ СПРАВОЧНИКА выше ` +
      `(ближайшую будущую с таким днём недели).\n` +
      `- Повтор («каждый день/по будням/еженедельно») → recurrence (рутина, kind=task), иначе null.\n` +
      `- У повтора время заполняется ТАК ЖЕ, как у разового: «каждый день в 21:30» → ` +
      `recurrence + time="21:30". Повтор время НЕ отменяет.\n` +
      `- «до HH:MM / крайний срок / дедлайн» → deadline, иначе null.\n` +
      `- title — краткое название без «добавь/поставь/напомни/в календарь».\n` +
      `Фраза: ${JSON.stringify(phrase)}${clarifyBlock}`;

    let parsed: any = null;
    try {
      const raw = await this.llmJson(prompt);
      if (raw == null) return { status: 'error', error: 'Разбор фразы недоступен' };
      parsed = this.parseJsonTolerant(raw);
    } catch (e: any) {
      this.logger.error(`quickAdd parse failed: ${e.message}`);
      return { status: 'error', error: 'Не удалось разобрать фразу' };
    }

    const decision = CalendarService.decideQuickAdd(parsed, tz);
    if (decision.kind === 'chat') return { status: 'chat' };
    if (decision.kind === 'clarify') return { status: 'clarify', question: decision.question };

    // create
    const { itemKind, title, date, time, durationMin, recurrence, deadline } = decision;
    if (itemKind === 'task' || recurrence) {
      // ДЕЛО/РУТИНА → облачный «дом дел» Линкеона (LinkeonTasksService), НЕ Яндекс-VTODO [owner 2026-08-02].
      // Рутина без дня — ок (повторяется); одноразовое дело всегда с днём (гейт в decideQuickAdd),
      // время по желанию (без времени берём 09:00, чтобы due не считалось просроченным с полуночи).
      // Рутине не нужен ДЕНЬ, но ЧАС ей нужен ровно так же, как одноразовому делу:
      // в самом правиле повтора часа нет (freq/byDay/interval), он живёт только в
      // якоре `due`. Пока здесь стоял `undefined`, разобранный час молча пропадал —
      // см. {@link routineDue}.
      const due = recurrence
        ? CalendarService.routineDue(date, time, localNow, tz)
        : offsetIso(`${date}T${time || DEFAULT_TASK_TIME}:00`, tz);
      const okc = await this.createTaskRouted(userId, { title, due, deadline, recurrence, note: parsed?.note });
      if (!okc) return { status: 'error', ok: false, error: 'Не удалось создать дело' };
      if (this.onWrite) this.onWrite(userId);
      // Для рутины здесь стояло слово «рутина», без часа, — и голосовой ассистент
      // подтверждал время по памяти о реплике человека, а не по ответу ручки.
      const whenText = recurrence
        ? CalendarService.routineWhenText(recurrence, due!)
        : time ? this.humanWhen(`${date}T${time}:00`, tz) : this.humanDay(date!, tz);
      return { status: 'created', ok: true, title, kind: 'task', whenText, datetime: due };
    }
    // событие: день + время + длительность гарантированы decideQuickAdd
    const datetime = `${date}T${time}:00`;
    const event: ProposedEvent = { title, datetime, durationMin, note: parsed?.note };
    const res = await this.createEvent(userId, event);
    if (!res.ok) return { status: 'error', ok: false, error: res.error || 'Не удалось добавить событие' };
    return { status: 'created', ok: true, title, kind: 'event', datetime, whenText: this.eventWhenText(datetime, durationMin, tz) };
  }

  /**
   * ЧИСТОЕ решение по разобранной фразе (без сети/БД — юнит-тестируемо). Возвращает: болтовня,
   * переспрос (не хватает обязательного слота) или готовые слоты для создания. Обязательные слоты:
   * СОБЫТИЕ = день+время+длительность; ДЕЛО = как минимум день (иначе невидимо в лаунчере);
   * РУТИНА (recurrence) = день не требуется. Переспрашиваем ТОЛЬКО недостающее (owner 2026-08-21).
   */
  static decideQuickAdd(parsed: any, tz: string = DEFAULT_TZ):
    | { kind: 'chat' }
    | { kind: 'clarify'; question: string }
    | {
        kind: 'create';
        itemKind: 'event' | 'task';
        title: string;
        date?: string;
        time?: string;
        durationMin?: number;
        recurrence?: Recurrence;
        deadline?: string;
      } {
    const title = String(parsed?.title || '').trim();
    if (parsed?.intent === 'chat' || !title) return { kind: 'chat' };

    const recurrence: Recurrence | undefined =
      parsed?.recurrence && (parsed.recurrence.freq === 'daily' || parsed.recurrence.freq === 'weekly')
        ? {
            freq: parsed.recurrence.freq,
            byDay: Array.isArray(parsed.recurrence.byDay) ? parsed.recurrence.byDay : undefined,
            interval: Number.isFinite(parsed.recurrence.interval) ? Number(parsed.recurrence.interval) : undefined,
          }
        : undefined;
    const itemKind: 'event' | 'task' = parsed?.kind === 'task' || recurrence ? 'task' : 'event';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed?.date)) ? String(parsed.date) : undefined;
    const time = CalendarService.normalizeTime(parsed?.time);
    const durationMin = Number.isFinite(parsed?.durationMin) && Number(parsed.durationMin) > 0 ? Number(parsed.durationMin) : undefined;
    const deadline = CalendarService.quickDeadline(parsed?.deadline, date, tz);

    // Рутина: день не нужен (повторяется). Создаём сразу.
    if (recurrence) return { kind: 'create', itemKind: 'task', title, time, durationMin, recurrence, deadline };

    // Какие обязательные слоты отсутствуют?
    const missing: ('date' | 'time' | 'duration')[] = [];
    if (!date) missing.push('date');
    if (itemKind === 'event' && !time) missing.push('time');
    if (missing.length) return { kind: 'clarify', question: CalendarService.clarifyQuestion(missing) };

    // ⚠️ Длительность БОЛЬШЕ НЕ ОБЯЗАТЕЛЬНА (owner 11.10.2026, отменяет правило 21.08).
    // Повод — живой отказ: «завтра в 15:25 флюорография у Савы» не создавалось, а
    // переспрос звучал «На сколько по времени?» и читался как «требует указать время»,
    // хотя время было названо. Люди так не говорят: длительность называют редко, а
    // отказывать из-за неё — значит не выполнить ясную команду. Час по умолчанию
    // ошибается максимум в конце слота; переспрос ошибался в самом факте добавления.
    const duration = itemKind === 'event' ? durationMin || DEFAULT_EVENT_MIN : durationMin;
    return { kind: 'create', itemKind, title, date, time, durationMin: duration, recurrence, deadline };
  }

  /**
   * Время к виду HH:MM — или undefined, если это не время.
   *
   * ⚠️ Раньше здесь стояла проверка `/^\d{2}:\d{2}$/`, и она молча теряла «8:15».
   * Люди говорят «в 8:15», «в 9:00» — одна цифра в часах, — и модель возвращает ровно то,
   * что сказано. Слот отбрасывался как невалидный, дальше шёл переспрос «Во сколько?» на
   * фразу, где время названо. Для владельца это выглядело как заблокированное добавление:
   * утренние занятия детей — как раз однозначные часы (owner 11.10.2026, «занятие Савы с
   * Вероникой в 8:15»).
   *
   * Диапазон проверяем сами: «25:70» формату соответствует, временем не является.
   */
  /**
   * Якорь рутины — ближайшее БУДУЩЕЕ вхождение с названным часом.
   *
   * ⚠️ Зачем вообще якорь. Правило повтора часа не содержит, поэтому хранить
   * его негде, кроме `due`. Раньше у рутины `due` не ставился («день не нужен,
   * она же повторяется»), и вместе с днём терялся час; TalerID разворачивает
   * рутину без `due` от `createdAt`, то есть от минуты, в которую человек
   * попросил. Живой звонок 10.12.2026: «ежедневно в 21:30» встало на 9:41.
   *
   * Строго в будущем: якорь, совпавший с текущей минутой, означал бы вхождение
   * «прямо сейчас», которого человек не просил.
   *
   * [localNow] уже сдвинут в местное время (wallClock) — части читаются через
   * getUTC*, ровно как в {@link dateReference}.
   */
  static routineDue(date: string | undefined, time: string | undefined, localNow: Date, tz: string = DEFAULT_TZ): string {
    const hhmm = CalendarService.normalizeTime(time) || DEFAULT_TASK_TIME;
    const day = date && DATE_ONLY_RE.test(date) ? date : CalendarService.nearestDay(hhmm, localNow);
    return offsetIso(`${day}T${hhmm}:00`, tz);
  }

  /** День ближайшего будущего вхождения: сегодня, если час ещё впереди, иначе завтра. */
  private static nearestDay(hhmm: string, localNow: Date): string {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date(localNow.getTime());
    if (h * 60 + m <= localNow.getUTCHours() * 60 + localNow.getUTCMinutes()) {
      d.setUTCDate(d.getUTCDate() + 1);
    }
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  }

  /**
   * Человеческое «когда» для рутины: «каждый день в 21:30», «по будням в 08:15».
   *
   * Это не украшение. Ответ ручки — единственное, на что голосовой ассистент
   * может опереться, подтверждая вслух; пока здесь было слово «рутина», он
   * называл час по памяти о собственной реплике и подтверждал то, чего не
   * произошло.
   */
  static routineWhenText(rec: Recurrence, due: string): string {
    const at = `в ${due.slice(11, 16)}`;
    const n = Number.isFinite(rec?.interval as any) && Number(rec.interval) > 1 ? Number(rec.interval) : 1;
    if (rec?.freq === 'weekly') {
      const days = CalendarService.weekDaysText(rec.byDay);
      if (days) return `по ${days} ${at}`;
      return n > 1 ? `каждые ${n} ${plural(n, 'недели', 'недель')} ${at}` : `каждую неделю ${at}`;
    }
    return n > 1 ? `каждые ${n} ${plural(n, 'дня', 'дней')} ${at}` : `каждый день ${at}`;
  }

  /** «будням» / «выходным» / «понедельникам и четвергам»; null — дни не заданы. */
  private static weekDaysText(byDay?: string[]): string | null {
    const days = Array.isArray(byDay) ? WEEK_ORDER.filter((d) => byDay.includes(d)) : [];
    if (!days.length) return null;
    const key = days.join(',');
    if (key === 'MO,TU,WE,TH,FR') return 'будням';
    if (key === 'SA,SU') return 'выходным';
    const names = days.map((d) => WEEK_NAMES[d]);
    return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} и ${names[names.length - 1]}`;
  }

  static normalizeTime(raw: unknown): string | undefined {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw ?? '').trim());
    if (!m) return undefined;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (!Number.isInteger(h) || !Number.isInteger(min) || h > 23 || min > 59) return undefined;
    return `${String(h).padStart(2, '0')}:${m[2]}`;
  }

  /**
   * Срок из разобранной фразы. Промпт просит полную дату, но на «до 18:00»
   * модель отвечает и голым часом — это час названного дня. Негодный срок
   * отбрасываем: добавление важнее, ронять его из-за необязательного поля нельзя.
   */
  private static quickDeadline(raw: unknown, date: string | undefined, tz: string): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const time = CalendarService.normalizeTime(raw);
    const at = time ? (date ? `${date}T${time}:00` : '') : raw.trim();
    return Number.isNaN(localToInstant(at, tz).getTime()) ? undefined : offsetIso(at, tz);
  }

  /** Один совмещённый вопрос по недостающим слотам («Во сколько и на сколько по времени?»). */
  static clarifyQuestion(missing: ('date' | 'time' | 'duration')[]): string {
    const label: Record<string, string> = { date: 'на какой день', time: 'во сколько', duration: 'на сколько по времени' };
    const parts = missing.map((m) => label[m]);
    const joined = parts.join(' и ');
    return joined.charAt(0).toUpperCase() + joined.slice(1) + '?';
  }

  /** Справочник «дата → день недели» на 8 дней от сегодня — чтобы LLM брал дату относительного дня
   *  по таблице, а не вычислял (путал ±1). [localNow] уже сдвинут в местное время (wallClock). */
  static dateReference(localNow: Date): string {
    const wd = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
    const lines: string[] = [];
    for (let i = 0; i < 8; i++) {
      const d = new Date(localNow.getTime() + i * 86400_000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      const rel = i === 0 ? ' — сегодня' : i === 1 ? ' — завтра' : i === 2 ? ' — послезавтра' : '';
      lines.push(`${y}-${m}-${day} — ${wd[d.getUTCDay()]}${rel}`);
    }
    return lines.join('\n');
  }

  /** Быстрый разбор фразы. Прямой OpenAI/OpenRouter gpt-4o-mini ПЕРВЫМ (~1с) — иначе claude CLI даёт
   *  ~5.5с паузу (owner: «долгая пауза после фразы»). Порядок: OpenAI (ключ есть на проде) →
   *  OpenRouter → claude CLI. JSON-режим. */
  private async llmJson(prompt: string): Promise<string | null> {
    const model = process.env.QUICKADD_MODEL || 'gpt-4o-mini';
    const endpoints: { url: string; key?: string; model: string }[] = [
      { url: 'https://api.openai.com/v1/chat/completions', key: process.env.OPENAI_API_KEY, model },
      { url: 'https://openrouter.ai/api/v1/chat/completions', key: process.env.OPENROUTER_API_KEY, model: `openai/${model}` },
    ];
    for (const ep of endpoints) {
      if (!ep.key) continue;
      try {
        const resp = await axios.post(
          ep.url,
          {
            model: ep.model,
            messages: [{ role: 'user', content: prompt }],
            response_format: { type: 'json_object' },
          },
          { headers: { Authorization: `Bearer ${ep.key}`, 'Content-Type': 'application/json' }, timeout: 20000 },
        );
        const c = resp.data?.choices?.[0]?.message?.content;
        if (c) return c;
      } catch (e: any) {
        this.logger.warn(`quickAdd LLM ${ep.url} failed (${e.message}); trying next`);
      }
    }
    return this.claudeCli ? await this.claudeCli.text(prompt, { model: 'claude-haiku-4-5' }) : null;
  }

  /** «сегодня» / «завтра» / «26.08» — день [day] (местные часы, wallClock) относительно сегодня в поясе tz. */
  private relativeDay(day: Date, tz: string): string {
    const today = wallClock(new Date(), tz);
    const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const diff = Math.round((utcDay(day) - utcDay(today)) / 86400_000);
    if (diff === 0) return 'сегодня';
    if (diff === 1) return 'завтра';
    return `${String(day.getUTCDate()).padStart(2, '0')}.${String(day.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /** «сегодня 11:00» / «завтра 15:30» / «29.07 11:00» — для inline-подтверждения в виджете. */
  private humanWhen(datetimeLocal: string, tz: string): string {
    const t = localToInstant(datetimeLocal, tz);
    if (Number.isNaN(t.getTime())) return datetimeLocal;
    const local = wallClock(t, tz);
    return `${this.relativeDay(local, tz)} ${local.toISOString().slice(11, 16)}`;
  }

  /** «сегодня» / «завтра» / «26.08» — для дела без конкретного времени (день есть, часа нет). */
  private humanDay(dateStr: string, tz: string): string {
    const day = new Date(`${dateStr}T00:00:00Z`);
    return Number.isNaN(day.getTime()) ? dateStr : this.relativeDay(day, tz);
  }

  /** «завтра 15:00–16:00» — событие с длительностью показываем ЯВНО (длительность не прячем). */
  private eventWhenText(datetimeLocal: string, durationMin: number, tz: string): string {
    const start = localToInstant(datetimeLocal, tz);
    if (Number.isNaN(start.getTime())) return this.humanWhen(datetimeLocal, tz);
    const end = wallClock(new Date(start.getTime() + durationMin * 60_000), tz);
    return `${this.humanWhen(datetimeLocal, tz)}–${end.toISOString().slice(11, 16)}`;
  }

  /** Толерантный JSON-парсер (модель иногда оборачивает в markdown/прозу). */
  private parseJsonTolerant(text: string): any | null {
    if (!text) return null;
    let s = text.trim();
    if (s.startsWith('```')) s = s.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
    try { return JSON.parse(s); } catch { /* fall through to brace scan */ }
    const start = s.indexOf('{');
    if (start === -1) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (esc) { esc = false; continue; }
      if (c === '\\') { if (inStr) esc = true; continue; }
      if (c === '"') { inStr = !inStr; continue; }
      if (!inStr && c === '{') depth++;
      if (!inStr && c === '}') { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
    }
    return null;
  }

  /**
   * Создать ДЕЛО/РУТИНУ из принятого предложения агента (propose_calendar_event kind='task').
   * Роутим в облачный «дом дел» Линкеона (linkeon_tasks) — как quick-add [owner 2026-08-02], а НЕ в
   * календарь-события. Рекуррентное дело = ОДНА строка-рутина (разворачивается при чтении в list()),
   * а не N событий — это и лечит баг «задача превратилась в кучу событий». `dates`-набор → по одному
   * делу на дату. `datetime` (локальное ISO без зоны) — срок/якорь первого вхождения; без него — без срока.
   * Ответ — что записано (по нему заводится напоминание); null — не записано.
   */
  async createTaskFromProposal(
    userId: string,
    event: StoredRecord['event'] & Pick<ProposedEvent, 'dates' | 'note'>,
    proposalId?: string,
  ): Promise<StoredRecord[] | null> {
    const title = String(event?.title || '').trim();
    if (!title) return null;
    const tz = await this.tz(userId);
    const { datetime, recurrence, note } = event;
    const items = event.dates?.length ? event.dates.slice(0, 100).map((d) => ({ key: d, datetime: d, recurrence: undefined })) : [{ key: '', datetime, recurrence }];
    const stored: StoredRecord[] = [];
    try {
      for (const it of items) {
        const due = it.datetime ? offsetIso(it.datetime, tz) : undefined;
        const uid = proposalId ? stableUuid(proposalId, 'task', it.key) : undefined;
        const r = await this.createTaskRouted(userId, { title, due, recurrence: it.recurrence, note }, uid);
        if (r) stored.push({ ...r, event: { title, datetime: it.datetime, recurrence: it.recurrence } });
      }
      if (stored.length < items.length) return null;
      this.onWrite?.(userId); // optimistic co-pilot refresh
      return stored;
    } catch (e: any) {
      this.logger.error(`createTaskFromProposal failed: ${e.message}`);
      return null;
    }
  }

  /**
   * Напомнить о записанном. true — напомним; undefined — не о чем (без времени, прошло, напомнит
   * подключённый календарь); false — запись есть, а напоминание не завелось: человеку надо сказать.
   */
  async remindAbout(userId: string, proposalId: string, stored: StoredRecord[] | undefined): Promise<boolean | undefined> {
    if (!stored?.length || !this.reminders) return undefined;
    try {
      return (await this.reminders.scheduleStored(userId, proposalId, stored, await this.tz(userId))) > 0 || undefined;
    } catch (e: any) {
      this.logger.error(`напоминание не заведено (предложение ${proposalId}): ${e.message}`);
      return false;
    }
  }

  /** О чём Linkeon ещё напомнит — для ассистента: время местное, у встречи отдельно её начало. */
  async listReminders(userId: string): Promise<PendingReminder[]> {
    return ((await this.reminders?.listPending(userId)) ?? []).map((r) => ({
      id: r.id, title: r.title, kind: r.source === 'linkeon_event' ? 'meeting' as const : 'task' as const,
      at: instantToLocal(r.dueAt, r.tz),
      ...(r.source === 'linkeon_event' ? { starts: r.occurrence } : {}),
      ...(r.recurrence && !r.snoozed ? { repeat: r.recurrence } : {}),
    }));
  }

  /** Больше не напоминать; dropMeeting — удалить и саму встречу, если её хранит Linkeon. */
  async cancelReminder(userId: string, id: string, dropMeeting = false): Promise<{ title: string; meetingDeleted: boolean } | null> {
    const r = await this.reminders?.cancel(userId, id);
    if (!r) return null;
    const drop = dropMeeting && r.source === 'linkeon_event' && !!r.refUid;
    return { title: r.title, meetingDeleted: drop && (await this.deleteEvent(userId, r.refUid!, 'linkeon')).ok };
  }

  /** Дело перенесли — напоминание переезжает следом. Сбой переносу не мешает: срок сверим при отправке. */
  async taskMoved(userId: string, uid: string, newDue: string, occurrenceDate?: string): Promise<void> {
    try {
      await this.reminders?.moved(userId, uid, localToInstant(newDue, await this.tz(userId)), occurrenceDate);
    } catch (e: any) {
      this.logger.warn(`напоминание не перенесено (дело ${uid}): ${e.message}`);
    }
  }

  /**
   * Переименовать дело/рутину по текущему названию (title уникален на практике). TalerID → находим
   * задачи широким окном listTasks (рутина отдаёт несколько вхождений с ОДНИМ uid — дедуплицируем)
   * и update_task(title). Локально → UPDATE linkeon_tasks. Возвращает число изменённых сущностей.
   */
  async renameTasksByTitle(userId: string, fromTitle: string, toTitle: string): Promise<number> {
    const from = String(fromTitle || '').trim();
    const to = String(toTitle || '').trim();
    if (!from || !to) return 0;
    if (await this.talerIdConnected(userId)) {
      const now = new Date();
      const tasks = await this.talerIdConnector.listTasks(userId, now, new Date(now.getTime() + 400 * 86_400_000), now);
      const uids = [...new Set(tasks.filter((t) => t.title === from && t.uid).map((t) => t.uid as string))];
      let n = 0;
      for (const uid of uids) {
        const r = await this.talerIdConnector.updateTask(userId, uid, { title: to });
        if (r.ok) n++;
      }
      this.onWrite?.(userId);
      return n;
    }
    const r = await this.pg.query(
      `UPDATE linkeon_tasks SET title = $3, updated_at = now() WHERE user_id = $1 AND title = $2`,
      [userId, from, to],
    );
    this.onWrite?.(userId);
    return r.rowCount ?? 0;
  }

  /**
   * Единая точка записи ДЕЛА/РУТИНЫ. Если у юзера подключён TalerID — пишем в календарь TalerID
   * (owner: TalerID = дефолт для дел И событий, как createEvent), иначе — в локальный «дом дел»
   * linkeon_tasks. Рекуррентное дело в обоих случаях = ОДНА запись (TalerID разворачивает сам).
   * idempotencyKey детерминированный (title+due+recurrence) → повторный «Добавить»/двойной accept
   * возвращает ту же задачу, а не плодит дубли.
   */
  private async createTaskRouted(
    userId: string,
    t: { title: string; due?: string; deadline?: string; note?: string; recurrence?: Recurrence },
    uid?: string,
  ): Promise<Pick<StoredRecord, 'source' | 'uid'> | null> {
    if (await this.talerIdConnected(userId)) {
      const key = 'lk-' + createHash('sha1')
        .update(`${userId}|${t.title}|${t.due || ''}|${t.recurrence ? JSON.stringify(t.recurrence) : ''}`)
        .digest('hex').slice(0, 40);
      const r = await this.talerIdConnector.createTask(userId, { ...t, idempotencyKey: key });
      return r.ok ? { source: 'talerid_task', uid: r.uid } : null;
    }
    return { source: 'linkeon_task', uid: (await this.linkeonTasks.create(userId, t, uid)).uid };
  }

  async createTask(userId: string, task: ProposedTask): Promise<{ ok: boolean; uid?: string; error?: string }> {
    const creds = await this.creds(userId);
    if (!creds || !creds.taskCollectionUrl) return { ok: false, error: 'Задачи недоступны' };
    try {
      const { uid } = await this.connector.createTask(creds, task);
      this.onWrite?.(userId); // optimistic: refresh co-pilot surface now
      return { ok: true, uid };
    } catch (e: any) {
      this.logger.error(`createTask failed: ${e.message}`);
      return { ok: false, error: 'Не удалось записать задачу' };
    }
  }

  async listTasks(userId: string, start: Date, end: Date): Promise<Task[]> {
    const creds = await this.creds(userId);
    if (!creds || !creds.taskCollectionUrl) return [];
    try {
      return await this.connector.listTasks(creds, start, end);
    } catch (e: any) {
      this.logger.error(`listTasks failed: ${e.message}`);
      return [];
    }
  }

  async setTaskDone(userId: string, uid: string, done: boolean): Promise<{ ok: boolean; error?: string }> {
    const creds = await this.creds(userId);
    if (!creds || !creds.taskCollectionUrl) return { ok: false, error: 'Задачи недоступны' };
    try {
      const ok = await this.connector.setTaskDone(creds, uid, done);
      if (!ok) return { ok: false, error: 'Не удалось обновить задачу' };
      this.onWrite?.(userId); // optimistic: refresh co-pilot surface now
      return { ok: true };
    } catch (e: any) {
      this.logger.error(`setTaskDone failed: ${e.message}`);
      return { ok: false, error: 'Не удалось обновить задачу' };
    }
  }
}
