import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import axios from 'axios';
import { PgService } from '../common/services/pg.service';
import { sendTelegramPayload } from '../common/telegram-alert';
import { FALLBACK_ORDER, FallbackProvider } from '../common/services/llm-fallback';
import { fallbackAlertLine } from './fallback-alert-line';
import { RELAY_FALLBACK_COMPONENT, RELAY_FALLBACK_LAST_SINCE, RELAY_FALLBACK_SINCE } from './relay-incident';

/** Запасной провайдер в /health релея. */
export interface RelayProviderHealth {
  enabled: boolean;
  ok: number;
  failed: number;
  downUntil?: number;
}

/**
 * Запасной путь релея из /health: поле fallback (relay-agent/llm-fallback.mjs,
 * stats()), а у релея до выката Kimi — прежнее поле qwen (только Qwen).
 */
export interface RelayFallbackHealth {
  windowMs: number;
  /** Окно Claude открыто до (0 — закрыто; релей сам обнуляет истёкшее). */
  breakerOpenUntil: number;
  /** Когда окно Claude открывалось последний раз (0 — никогда). */
  lastOpenedAt: number;
  /** Когда Claude последний раз ответил; undefined — релей поле не отдаёт (старый). */
  lastClaudeOkAt?: number;
  providers: Partial<Record<FallbackProvider, RelayProviderHealth>>;
}

const num = (v: unknown): number => Number(v) || 0;

/** null — в /health нет ни fallback, ни qwen (релей без запасного пути или не ответил). */
export function readRelayFallback(health: any): RelayFallbackHealth | null {
  const fb = health?.fallback;
  if (fb && typeof fb === 'object') {
    const providers: Partial<Record<FallbackProvider, RelayProviderHealth>> = {};
    for (const n of FALLBACK_ORDER) {
      const p = fb.providers?.[n];
      if (p && typeof p === 'object') {
        providers[n] = { enabled: p.enabled === true, ok: num(p.ok), failed: num(p.failed), downUntil: num(p.downUntil) };
      }
    }
    return {
      windowMs: num(fb.windowMs) || 900_000,
      breakerOpenUntil: num(fb.breakerOpenUntil),
      lastOpenedAt: num(fb.lastOpenedAt),
      lastClaudeOkAt: 'lastClaudeOkAt' in fb ? num(fb.lastClaudeOkAt) : undefined,
      providers,
    };
  }
  const qw = health?.qwen;
  if (qw && typeof qw === 'object') {
    return {
      windowMs: num(qw.windowMs) || 900_000,
      breakerOpenUntil: num(qw.breakerOpenUntil),
      lastOpenedAt: num(qw.lastOpenedAt),
      lastClaudeOkAt: 'lastClaudeOkAt' in qw ? num(qw.lastClaudeOkAt) : undefined,
      providers: { qwen: { enabled: qw.enabled === true, ok: num(qw.ok), failed: num(qw.failed) } },
    };
  }
  return null;
}

function totals(fb: RelayFallbackHealth): { ok: number; failed: number } {
  let ok = 0;
  let failed = 0;
  for (const n of FALLBACK_ORDER) {
    ok += fb.providers[n]?.ok ?? 0;
    failed += fb.providers[n]?.failed ?? 0;
  }
  return { ok, failed };
}

/**
 * active — релей сейчас отвечает через запасных (окно Claude открыто, или были
 * аварийные ходы за окно статистики, или Claude с момента последнего сбоя ни
 * разу не ответил); idle — нет; unknown — /health не ответил или в нём нет
 * запасного пути. Ходы по выбору пользователя релей в эти счётчики не пишет.
 *
 * breakerOpenUntil сравнивается с нулём, а не с часами бэкенда: окно на релее
 * закрывается само через 5 мин, и релей сам обнуляет поле, когда оно истекло.
 * Сверка с часами бэкенда давала ложный отбой: окно истекало раньше, чем Claude
 * успевал ответить хотя бы раз (редкие ходы ночью) — третье условие
 * (lastOpenedAt/lastClaudeOkAt) ловит именно этот случай.
 */
export function relayFallbackVerdict(health: any, _now: number = Date.now()): 'active' | 'idle' | 'unknown' {
  const fb = readRelayFallback(health);
  if (!fb) return 'unknown';
  const { ok, failed } = totals(fb);
  if (fb.breakerOpenUntil > 0) return 'active';
  if (ok + failed > 0) return 'active';
  // Состояние в памяти релея пустое и сразу после рестарта процесса — тот же
  // набор нулей, что у «окно никогда не открывалось»: отличить нельзя. От
  // старого релея (поля lastClaudeOkAt нет вовсе) — только по наличию поля.
  if (fb.lastClaudeOkAt !== undefined && fb.lastOpenedAt === 0 && fb.lastClaudeOkAt === 0) return 'unknown';
  if (fb.lastOpenedAt > 0 && !((fb.lastClaudeOkAt ?? 0) >= fb.lastOpenedAt)) return 'active';
  return 'idle';
}

export function relayFallbackAlertText(fb: RelayFallbackHealth): string {
  const mins = Math.round(fb.windowMs / 60_000);
  // <code>, не обратные кавычки: Telegram в parse_mode: 'HTML' их не раскрывает.
  const fixLine = 'Починка: на релее <code>claude</code> → /login, либо ждать сброса лимита подписки.';
  const { ok, failed } = totals(fb);
  // Активность только по «Claude молчит с момента сбоя»: ходов не было ни на
  // Claude, ни на запасных, окно само истекло — счётчики были бы шумом.
  if (ok === 0 && failed === 0 && fb.breakerOpenUntil === 0 && fb.lastOpenedAt > 0 && !((fb.lastClaudeOkAt ?? 0) >= fb.lastOpenedAt)) {
    return `<b>🟠 Релей: Claude не отвечал с момента сбоя — запасные за ${mins} мин не понадобились</b>\n${fixLine}`;
  }
  // Ответов ноль, ошибки есть: молчат все пути — «отвечают через запасные» было бы неправдой.
  const allDown = ok === 0 && failed > 0;
  const title = allDown
    ? '🔴 Релей: Claude недоступен, запасные тоже не отвечают'
    : '🟠 Релей: Claude недоступен — ассистенты отвечают через запасные';
  // Строка запасных — та же, что в алерте CLI: «Запасные за 15 мин: Qwen — …;
  // Kimi — не настроен; Codex — не настроен» (окно впереди, а не хвостом к последнему провайдеру).
  return `<b>${title}</b>\n${fallbackAlertLine(fb)}.\n${fixLine}`;
}

/** «26 ч 15 мин» / «45 мин» — для напоминания о длящейся аварии. */
export function humanDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} мин`;
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

/**
 * Напоминание, пока релей всё ещё отвечает через запасных.
 *
 * ⚠️ Авария 14–15.12.2026: первый алерт ушёл вовремя, в 12:15, — и больше
 * сторож не сказал ничего. Запасные держали ответы СУТКИ, и всё это время
 * человек платил по запасной формуле (тариф чужой модели CLI не знает, цену
 * хода он не отдаёт), а узнали мы об этом из обращения пользователя про
 * деньги. Один алерт на эпизод — это не сторож, пока эпизод длится сутки.
 */
export function relayFallbackReminderText(fb: RelayFallbackHealth, sinceMs: number | null, now: number): string {
  // Длительность показываем, только если начало эпизода известно и оно раньше
  // «сейчас». Неизвестно — молчим, а не придумываем.
  const lasted = sinceMs !== null && now > sinceMs ? ` уже ${humanDuration(now - sinceMs)}` : '';
  return (
    `<b>🟠 Релей: Claude всё ещё недоступен${lasted}</b>\n` +
    `${fallbackAlertLine(fb)}.\n` +
    'Пока это длится, ходы идут мимо Claude, а списание считается по запасной формуле — дороже счёта.\n' +
    'Починка: на релее <code>claude</code> → /login, либо ждать сброса лимита подписки.'
  );
}

const COMPONENT = RELAY_FALLBACK_COMPONENT;
/**
 * Начало эпизода — отдельной строкой того же журнала: updated_at у COMPONENT
 * двигается на каждом напоминании и началом быть перестал. Второй компонент —
 * приём из AlertDeliveryService (там так же живёт TG_PROOF), миграции не нужно.
 * LAST_SINCE — начало последнего закончившегося эпизода: его читает ИИ-поддержка
 * (relay-incident.ts), чтобы узнать аварию в жалобе, пришедшей после отбоя.
 */
const SINCE = RELAY_FALLBACK_SINCE;
const LAST_SINCE = RELAY_FALLBACK_LAST_SINCE;
const REALERT_HOURS = Number(process.env.RELAY_FALLBACK_REALERT_H || 3);

/**
 * Запасные на релее не должны прятать сбой Claude: раз в 15 минут читаем
 * /health релея и шлём алерт в начале аварийного режима и отбой в конце
 * (spec 2026-10-30-llm-provider-switch, 2026-10-31-kimi-provider-design).
 * Антиповтор — та же таблица monitor_alert_state, что у алерта CLI; имена
 * компонента и выключателя прежние.
 */
@Injectable()
export class RelayQwenMonitorService {
  private readonly log = new Logger(RelayQwenMonitorService.name);

  constructor(private readonly pg: PgService) {}

  @Cron('30 */15 * * * *')
  async tick(): Promise<void> {
    await this.check();
  }

  async check(now: number = Date.now()): Promise<'active' | 'idle' | 'unknown'> {
    // test.linkeon.io: AGENT_URL там указывает на боевой релей (нет своего
    // стенда) — без выключателя test дублировал бы алерты прода.
    if ((process.env.RELAY_QWEN_MONITOR || '').toLowerCase() === 'off') return 'unknown';
    const base = (process.env.AGENT_URL || 'https://r.linkeon.io').replace(/\/+$/, '');
    let health: any = null;
    try {
      health = (await axios.get(`${base}/health`, { timeout: 10_000 })).data;
    } catch (e: any) {
      this.log.warn(`relay /health недоступен: ${e?.message}`);
    }
    const verdict = relayFallbackVerdict(health, now);
    if (verdict === 'unknown') return verdict;
    const state = await this.getState(COMPONENT);
    if (verdict === 'active' && !state.alerted) {
      await this.send(relayFallbackAlertText(readRelayFallback(health)!));
      await this.setAlerted(COMPONENT, true);
      await this.setAlerted(SINCE, true);
      // Начало прошлой аварии к новой не относится: снимаем, чтобы при сбое
      // записи SINCE поддержка не назвала началом аварию недельной давности.
      await this.setAlerted(LAST_SINCE, false);
      this.log.error('relay: Claude недоступен, ходы идут через запасных — алерт отправлен');
    } else if (verdict === 'active' && state.alerted) {
      // Авария длится. Напоминаем по кулдауну: один алерт на эпизод 14.12.2026
      // дал сутки тишины при живой поломке.
      const cooled = !state.updatedAt || now - state.updatedAt.getTime() >= REALERT_HOURS * 3600_000;
      if (!cooled) return verdict;
      const since = await this.getState(SINCE);
      const sinceMs = since?.alerted && since.updatedAt ? since.updatedAt.getTime() : null;
      await this.send(relayFallbackReminderText(readRelayFallback(health)!, sinceMs, now));
      await this.setAlerted(COMPONENT, true);
      this.log.error('relay: Claude всё ещё недоступен — напоминание отправлено');
    } else if (verdict === 'idle' && state.alerted) {
      await this.send('<b>🟢 Релей: Claude снова отвечает</b>\nЗапасные за последние 15 мин не понадобились.');
      // Начало эпизода — в LAST_SINCE до сброса SINCE: после отбоя поддержка
      // должна видеть, с какого по какое время шла авария.
      const since = await this.getState(SINCE);
      if (since.alerted && since.updatedAt) await this.setAt(LAST_SINCE, since.updatedAt);
      await this.setAlerted(COMPONENT, false);
      await this.setAlerted(SINCE, false);
      this.log.warn('relay: запасные больше не нужны — отбой отправлен');
    }
    return verdict;
  }

  /**
   * Сбой чтения — «не алертили»: сторож обязан шуметь, а не молчать (поведение
   * прежнее, его пинит тест «сбой чтения monitor_alert_state»). Для сторожа,
   * чья беда — молчание, тихий отказ хуже повтора.
   */
  private async getState(component: string): Promise<{ alerted: boolean; updatedAt: Date | null }> {
    try {
      const r = await this.pg.query(
        'SELECT alerted, updated_at FROM monitor_alert_state WHERE component=$1', [component],
      );
      const row = r.rows[0];
      if (!row) return { alerted: false, updatedAt: null };
      return { alerted: row.alerted === true, updatedAt: row.updated_at ? new Date(row.updated_at) : null };
    } catch { return { alerted: false, updatedAt: null }; }
  }

  private async setAlerted(component: string, alerted: boolean): Promise<void> {
    try {
      await this.pg.query(
        `INSERT INTO monitor_alert_state (component, alerted, updated_at) VALUES ($1,$2,now())
         ON CONFLICT (component) DO UPDATE SET alerted=$2, updated_at=now()`,
        [component, alerted],
      );
    } catch (e: any) { this.log.error(`setAlerted(${component}) failed: ${e.message}`); }
  }

  /** Строка журнала с заданным временем, а не now(): перенос начала эпизода. */
  private async setAt(component: string, at: Date): Promise<void> {
    try {
      await this.pg.query(
        `INSERT INTO monitor_alert_state (component, alerted, updated_at) VALUES ($1,true,$2)
         ON CONFLICT (component) DO UPDATE SET alerted=true, updated_at=$2`,
        [component, at],
      );
    } catch (e: any) { this.log.error(`setAt(${component}) failed: ${e.message}`); }
  }

  private async send(text: string): Promise<void> {
    const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
    const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
    if (!TG_TOKEN || !TG_CHAT) { this.log.warn(`relay fallback alert (no Telegram creds): ${text.replace(/<[^>]+>/g, '')}`); return; }
    try {
      await sendTelegramPayload({ chat_id: TG_CHAT, parse_mode: 'HTML', text }, { timeout: 8000 });
    } catch (e: any) {
      this.log.error(`relay fallback Telegram alert failed: ${e?.message || 'unknown'}`);
    }
  }
}
