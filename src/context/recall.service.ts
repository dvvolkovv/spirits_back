import { Injectable, Logger, Optional } from '@nestjs/common';
import { PgService } from '../common/services/pg.service';
import { TalerIdNotesConnector } from '../talerid/talerid-notes.connector';
import { ChatContextResetService } from '../chat/context-reset/context-reset.service';
import { HOST_AGENT_ID } from '../voice-call/voice-call.types';
import {
  RecallCandidate, RecallItem, RecallKind, bestWindow, capRecall, plainForModel, prefilterRoots,
  rankRecall,
} from './recall';

/** Сколько прошлых разговоров просматриваем. Больше полусотни человек не помнит и сам. */
const TALKS_LIMIT = 50;
/** Сколько звонков поднимаем ДОСЛОВНО: предфильтр уже отсёк несовпавшие. */
const VERBATIM_LIMIT = 10;
/** Сколько совпавших сообщений переписки поднимаем. */
const CHAT_LIMIT = 10;
/** Соседей вокруг совпавшей реплики звонка. */
const TALK_RADIUS = 2;

/**
 * Сроки ожидания заметок, мс.
 *
 * ⚠️ Заметки лежат в TalerID за MCP, и у `callTool` СВОЕГО срока нет вовсе:
 * неотвечающий сервис держал бы вызов столько, сколько держит сокет. Для
 * витрины это особенно дорого — она собирается на старте звонка, пока человек
 * слушает гудки, поэтому её срок короче: лучше позвонить без перечня
 * заголовков, чем на секунды позже. Для поиска срок длиннее, но всё равно
 * меньше, чем ждёт воркер (5 с), иначе ждать будет уже некому.
 */
const NOTES_DEADLINE_MS = { digest: 1500, search: 3500 };

/** Ждать не дольше срока: опоздавший источник отдаёт пустое, а не держит звонок. */
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}
/** Сколько строк каждого вида показываем в преамбуле звонка. */
const DIGEST_EACH = 5;
/** Бюджет витрины по умолчанию; живой приходит из PROFILES (секция `memory`). */
const DIGEST_BUDGET = 900;
/** Потолок темы разговора в витрине: это подпись, а не пересказ. */
const DIGEST_TITLE_CHARS = 60;

/**
 * Что ассистент может вспомнить: заметки человека и резюме его прошлых разговоров.
 *
 * ⚠️ `userId` сюда приходит ТОЛЬКО со стороны сервера — из звонка по `callId`.
 * Аргументом инструмента его подменил бы кто угодно, у кого есть подпись
 * воркера; то же правило, что у ходового токена MCP («пользователь из
 * подписи, аргумента userId нет», `src/mcp/linkeon-tool.token.ts`).
 *
 * Спека: `docs/superpowers/specs/2026-11-14-roman-recall-design.md`.
 */
@Injectable()
export class RecallService {
  private readonly logger = new Logger(RecallService.name);

  /** Сроки ожидания заметок. Поле, а не константа, — чтобы тест не ждал по-настоящему. */
  readonly deadlines = { ...NOTES_DEADLINE_MS };

  constructor(
    private readonly pg: PgService,
    @Optional() private readonly notes?: TalerIdNotesConnector,
    @Optional() private readonly contextResets?: ChatContextResetService,
  ) {}

  /**
   * Найти не больше трёх кусков записанного по запросу, сказанному вслух.
   *
   * Видов четыре, а потолок прежний: глубина добавляет ВИДЫ, а не объём. Сверх
   * пересказов (резюме звонков и заметки) поднимается дословное — окно
   * расшифровки и окно переписки той же пары. Это и есть ответ на «деталь, до
   * которой резюме не дожило»: до v2 она была недостижима ничем.
   */
  async search(
    userId: string,
    query: string,
    kind?: RecallKind,
    agentId: number = HOST_AGENT_ID,
  ): Promise<RecallItem[]> {
    const want = (k: RecallKind) => !kind || kind === k;
    // Точка «Чистого листа» нужна только дословным источникам (см. resetAt).
    const resetAt = want('talk') || want('chat') ? await this.resetAt(userId, agentId) : null;
    const [notes, talks, verbatim, chat] = await Promise.all([
      want('note') ? this.noteCandidates(userId, this.deadlines.search) : Promise.resolve([]),
      want('talk') ? this.talkCandidates(userId) : Promise.resolve([]),
      want('talk') ? this.verbatimCandidates(userId, query, resetAt) : Promise.resolve([]),
      want('chat') ? this.chatCandidates(userId, agentId, query, resetAt) : Promise.resolve([]),
    ]);
    return capRecall(rankRecall([...notes, ...talks, ...verbatim, ...chat], query));
  }

  /**
   * Точка «Чистого листа» пары — и почему она тут не для всех.
   *
   * Решение владельца 17.11.2026 (`2026-11-17-context-reset-design.md`): память
   * Романа — заметки и ИТОГИ звонков — точкой не отсекается, «оставить».
   * Дословное — отсекается: ровно так же точку соблюдают «Из переписки» и
   * подхват прошлого разговора. Правило одной строкой: **пересказ остаётся,
   * дословное отсекается**. «Чистый лист» человек ставит, чтобы ассистент забыл
   * сказанное, а не чтобы потерять свои выводы.
   */
  private resetAt(userId: string, agentId: number): Promise<Date | null> {
    return ChatContextResetService.getOrNull(
      this.contextResets, userId, String(agentId), (m) => this.logger.warn(m),
    );
  }

  /**
   * Витрина для преамбулы: только заголовки и даты.
   *
   * Без неё инструмент не позовут. Модель не ищет там, где не знает, что
   * что-то есть, — и вместо поиска честно отвечает «у меня нет доступа»
   * (живой звонок 13.11.2026). Текста здесь нет намеренно: преамбула едет в
   * каждый звонок и платится аудио-токенами.
   */
  async digest(userId: string, budget: number = DIGEST_BUDGET): Promise<string> {
    const [notes, talks] = await Promise.all([
      this.noteCandidates(userId, this.deadlines.digest),
      this.talkCandidates(userId),
    ]);
    const line = (c: RecallCandidate) => {
      const d = c.at ? new Date(c.at) : null;
      const when = d ? `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}` : '';
      const title = c.title.length > DIGEST_TITLE_CHARS
        ? c.title.slice(0, DIGEST_TITLE_CHARS - 1) + '…'
        : c.title;
      return when ? `${when} ${title}` : title;
    };
    const fresh = (list: RecallCandidate[]) =>
      [...list].sort((a, b) => b.at - a.at).slice(0, DIGEST_EACH).map(line).filter(Boolean);

    const head =
      '--- Что уже записано ---\n' +
      'Это только заголовки. Текст доставай инструментом recall, не придумывай по заголовку.\n';
    let left = budget - head.length;
    if (left <= 0) return '';

    // ⚠️ Бюджет делится МЕЖДУ видами, а не отрезается с хвоста готового текста.
    // Раньше секцию резал общий потолок снаружи (`memory=501` при потолке 500 —
    // живой звонок 10.12.2026), а заметки печатаются первыми, и терялся всегда
    // перечень разговоров — ровно то, по чему модель понимает, что тема уже
    // была, и зовёт recall. Неизрасходованное заметками достаётся разговорам.
    const parts: string[] = [];
    const notesLine = RecallService.fitLine('Заметки: ', fresh(notes), Math.floor(left / 2));
    if (notesLine) { parts.push(notesLine); left -= notesLine.length + 1; }
    const talksLine = RecallService.fitLine('Прошлые разговоры: ', fresh(talks), left);
    if (talksLine) parts.push(talksLine);

    return parts.length ? head + parts.join('\n') : '';
  }

  /** Строка из ЦЕЛЫХ элементов, пока влезают: обрез хвоста потерял бы последний молча. */
  private static fitLine(prefix: string, items: string[], cap: number): string {
    if (cap <= prefix.length) return '';
    const kept: string[] = [];
    let used = prefix.length;
    for (const it of items) {
      const add = kept.length ? it.length + 2 : it.length; // «; » между элементами
      if (used + add > cap) break;
      used += add;
      kept.push(it);
    }
    return kept.length ? prefix + kept.join('; ') : '';
  }

  /**
   * Заметки живут в TalerID через MCP. Его падение не повод отвечать «ничего
   * не помню»: разговоры лежат в нашей базе и возвращаются в любом случае.
   */
  private async noteCandidates(userId: string, deadlineMs: number): Promise<RecallCandidate[]> {
    if (!this.notes) return [];
    try {
      const list = await withDeadline(this.notes.listNotes(userId), deadlineMs, null);
      if (list === null) {
        this.logger.warn(`заметки для ${userId} не успели за ${deadlineMs} мс — иду без них`);
        return [];
      }
      return (list || []).map((n) => ({
        kind: 'note' as const,
        title: String(n.title || '').trim() || 'Заметка',
        text: String(n.content || ''),
        at: n.updatedAt ? new Date(n.updatedAt).getTime() || 0 : 0,
      }));
    } catch (e: any) {
      this.logger.warn(`заметки для ${userId} не прочитались: ${e?.message}`);
      return [];
    }
  }

  /**
   * Резюме прошлых разговоров — настоящая нить тем.
   *
   * Заметка появляется, только если ассистент предложил, а человек
   * подтвердил (14.11.2026: предложил, подтверждения не было, портрет остался
   * бы нигде). Резюме пишется после каждого завершённого звонка.
   */
  private async talkCandidates(userId: string): Promise<RecallCandidate[]> {
    try {
      const res = await this.pg.query(
        `SELECT started_at, summary FROM voice_calls
          WHERE user_id = $1 AND status = 'completed'
            AND summary IS NOT NULL AND btrim(summary) <> ''
          ORDER BY started_at DESC LIMIT ${TALKS_LIMIT}`,
        [userId],
      );
      return (res.rows || []).map((r: any) => {
        const summary = String(r.summary || '');
        return {
          kind: 'talk' as const,
          title: RecallService.topicOf(summary),
          text: summary,
          at: new Date(r.started_at).getTime() || 0,
        };
      });
    } catch (e: any) {
      this.logger.warn(`прошлые разговоры для ${userId} не прочитались: ${e?.message}`);
      return [];
    }
  }

  /**
   * Дословные куски ЗВОНКОВ: то, что резюме не удержало.
   *
   * ⚠️ Зачем вообще. Резюме — пересказ, и деталь (цифра, условие, чья-то точная
   * формулировка) до него часто не доживает. В v1 расшифровки были прямо
   * отложены («что НЕ делаем»), и такая деталь была недостижима ничем: в
   * контекст она не влезала, а искать было негде.
   *
   * Предфильтр делает Postgres по корням запроса — в Node едут только совпавшие
   * звонки, и всегда в пределах одного `user_id`. Дальше берётся ОКНО вокруг
   * лучшей реплики: см. {@link bestWindow}.
   */
  private async verbatimCandidates(
    userId: string,
    query: string,
    resetAt: Date | null,
  ): Promise<RecallCandidate[]> {
    const roots = prefilterRoots(query);
    if (!roots.length) return [];
    try {
      const params: any[] = [userId, resetAt ? resetAt.toISOString() : null];
      const match = roots
        .map((r) => { params.push(`%${r}%`); return `transcript::text ILIKE $${params.length}`; })
        .join(' OR ');
      const res = await this.pg.query(
        `SELECT started_at, summary, transcript FROM voice_calls
          WHERE user_id = $1 AND transcript IS NOT NULL
            AND ($2::timestamptz IS NULL OR started_at > $2::timestamptz)
            AND (${match})
          ORDER BY started_at DESC LIMIT ${VERBATIM_LIMIT}`,
        params,
      );
      const out: RecallCandidate[] = [];
      for (const r of res.rows || []) {
        const turns = Array.isArray(r.transcript) ? r.transcript : [];
        const lines = turns
          .map((t: any) => ({
            // Кто говорит — обязательно: без этого модель приписывает слова человека себе.
            who: t?.role === 'user' ? 'Человек' : 'Ты',
            text: String(t?.text ?? t?.content ?? '').replace(/\s+/g, ' ').trim(),
          }))
          .filter((l: { text: string }) => l.text);
        const win = bestWindow(lines.map((l: { text: string }) => l.text), query, TALK_RADIUS);
        if (!win) continue;
        out.push({
          kind: 'talk',
          title: `${RecallService.topicOf(String(r.summary || ''))} (дословно)`,
          text: lines.slice(win.from, win.to + 1)
            .map((l: { who: string; text: string }) => `${l.who}: ${l.text}`).join('\n'),
          at: new Date(r.started_at).getTime() || 0,
        });
      }
      return out;
    } catch (e: any) {
      this.logger.warn(`расшифровки для ${userId} не прочитались: ${e?.message}`);
      return [];
    }
  }

  /**
   * Переписка ТОЙ ЖЕ пары: то, что ушло за край окна «Из переписки».
   *
   * ⚠️ Пары, а не человека целиком. Разговор с другим специалистом — отдельное
   * решение со своей ценой приватности (спека, «Что НЕ делаем в v2»): чужая
   * переписка не должна оказаться в рту у ассистента, с которым её не вели.
   *
   * Соседей берёт сам Postgres оконными функциями — иначе предфильтр по
   * содержимому отрезал бы ровно те строки, ради которых окно и нужно.
   */
  private async chatCandidates(
    userId: string,
    agentId: number,
    query: string,
    resetAt: Date | null,
  ): Promise<RecallCandidate[]> {
    const roots = prefilterRoots(query);
    if (!roots.length) return [];
    try {
      const params: any[] = [`${userId}_${agentId}`, resetAt ? resetAt.toISOString() : null];
      const match = roots
        .map((r) => { params.push(`%${r}%`); return `content ILIKE $${params.length}`; })
        .join(' OR ');
      const res = await this.pg.query(
        `WITH thread AS (
           SELECT created_at, sender_type, content,
                  lag(sender_type) OVER w AS prev_who, lag(content) OVER w AS prev,
                  lead(sender_type) OVER w AS next_who, lead(content) OVER w AS next
             FROM custom_chat_history
            WHERE session_id = $1
              AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz)
           WINDOW w AS (ORDER BY created_at)
         )
         SELECT * FROM thread WHERE (${match}) ORDER BY created_at DESC LIMIT ${CHAT_LIMIT}`,
        params,
      );
      return (res.rows || []).map((r: any) => ({
        kind: 'chat' as const,
        title: 'Переписка',
        text: [
          RecallService.said(r.prev_who, r.prev),
          RecallService.said(r.sender_type, r.content),
          RecallService.said(r.next_who, r.next),
        ].filter(Boolean).join('\n'),
        at: new Date(r.created_at).getTime() || 0,
      }));
    } catch (e: any) {
      this.logger.warn(`переписка для ${userId} не прочиталась: ${e?.message}`);
      return [];
    }
  }

  /**
   * «Человек: …» / «Ты: …»; пустое сообщение — пустая строка, её отфильтруют.
   *
   * Чистится тем же {@link plainForModel}, что и «Из переписки»: иначе кусок
   * ленты утащил бы в модель `{{voice_call: …}}` и адреса вложений — ровно ту
   * разметку, ради снятия которой помощник и появился.
   */
  private static said(who: unknown, text: unknown): string {
    const t = plainForModel(text);
    return t ? `${who === 'human' ? 'Человек' : 'Ты'}: ${t}` : '';
  }

  /**
   * Тема разговора — первая СОДЕРЖАТЕЛЬНАЯ строка резюме, без разметки.
   *
   * ⚠️ Снималось только `о чём говорили:` — с двоеточием. Живые резюме пишутся
   * `**О чём говорили.**`, с точкой, и в витрине вместо тем стояли подписи вида
   * «О чём говорили. Человек попросил…»: пять строк, начинающихся одинаково,
   * темой не выглядят ни для человека, ни для модели. Зачин, занявший строку
   * целиком, пропускаем и берём следующую — там обычно и стоит заголовок темы.
   */
  static topicOf(summary: string): string {
    for (const raw of String(summary || '').split('\n')) {
      const clean = raw
        .trim()
        .replace(/\*\*/g, '')
        .replace(/^[-*•]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^о\s+ч[ёе]м\s+говорили[:.]?\s*/i, '')
        .trim();
      if (!clean) continue;
      return clean.length > 120 ? clean.slice(0, 119) + '…' : clean;
    }
    return 'Разговор';
  }
}
