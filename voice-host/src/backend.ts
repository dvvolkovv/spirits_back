import { createHmac } from 'node:crypto';

const BACKEND = process.env.BACKEND_URL || 'https://my.linkeon.io';
const SECRET = process.env.VOICE_CALLBACK_SECRET || '';

function sign(raw: string): string {
  return createHmac('sha256', SECRET).update(raw, 'utf8').digest('hex');
}

/**
 * Таймауты подобраны под роль вызова, а не одинаковые.
 *
 * `ask` живёт внутри тула, который OpenAI Realtime исполняет СИНХРОННО и
 * держит разговор, пока тот не вернётся. Зависший бэкенд без таймаута — это
 * тишина в трубке на весь undici-дефолт (300 с), то есть ровно то поведение,
 * ради ухода от которого мы отказались от remote MCP. Две секунды хватает:
 * ручка только пишет строку и ставит job в очередь.
 */
const TIMEOUT_MS: Record<string, number> = {
  ask: 2_000,
  document: 2_000,
  complete: 15_000,
  failed: 5_000,
  // Отметка «во встречу пришёл первый человек» — учётная. Ждать её долго
  // незачем: разговор от неё не зависит.
  'meeting-first-human': 5_000,
  // Создание бота Attendee — это запуск целого Chrome на его стороне и заход
  // на страницу Meet, а не запись строки. 2 секунды, как у ask/document,
  // здесь били бы по живым, но чуть медленным попыткам входа.
  'meet-bot': 15_000,
  // Сообщение в чат встречи. Тул синхронный, разговор ждёт — значит ждать
  // можно ровно столько, сколько терпимо молчание в живой встрече. Ручка
  // только просит мост создать запрос на отправку.
  'meeting-chat': 3_000,
  // Расписание. Тул синхронный, разговор ждёт его возврата, поэтому ждать
  // можно ровно столько, сколько терпимо молчание в трубке. Ручка читает
  // календарь и дела пользователя — это БД, а не поход в LLM.
  schedule: 3_000,
  // Заметка, как и документ: ручка только ставит сочинение в очередь.
  note: 2_000,
  'calendar-add': 30_000,
  // Поиск по заметкам и резюме прошлых разговоров. Тул синхронный, разговор
  // ждёт — но заметки лежат в TalerID за MCP, то есть это поход по сети, а не
  // в свою базу. Пять секунд: дольше молчания в трубке не выдержать, а
  // пустой ответ честнее зависшего.
  recall: 5_000,
};

async function post<T>(path: string, body: unknown): Promise<T> {
  const raw = JSON.stringify(body);
  const res = await fetch(`${BACKEND}/webhook/voice-call/internal/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-voice-signature': sign(raw) },
    body: raw,
    signal: AbortSignal.timeout(TIMEOUT_MS[path] ?? 10_000),
  });
  if (!res.ok) throw new Error(`${path} → ${res.status}`);
  return res.json() as Promise<T>;
}

export type AskResult =
  | { status: 'asked'; jobId: string; specialist: string }
  | { status: 'rejected'; reason: 'unknown_specialist' };

/** Реплика из транскрипта звонка — то же, что бэкенд ждёт в /internal/complete. */
export type TranscriptEntry = {
  role: 'user' | 'assistant';
  text: string;
  ts: number;
  /**
   * Кто это сказал — по активному говорящему LiveKit. Есть только на встрече
   * и только у человеческих реплик. Разметка приблизительная: при перебивании
   * и хоровой речи имя будет неверным.
   */
  speaker?: string;
};

/** Учёт аудио-токенов Realtime-сессии — то же, что CompletePayload['usage'] на бэке. */
export type CallUsage = {
  audioInputTokens: number;
  audioOutputTokens: number;
  /**
   * Сколько из audioInputTokens приехало из кеша. Это ЧАСТЬ целого, а не
   * добавка: свежий звук — разность. Необязательное, потому что старый воркер
   * поля не шлёт; бэкенд тогда считает кеш нулевым, ровно как считал всегда.
   */
  cachedAudioInputTokens?: number;
  model: string;
};

/** Кто был на встрече — то же, что бэкенд ждёт в voice_calls.participants. */
export type MeetingParticipant = { name: string; joinedAt: number };

/** Кусок записанного: заметка, разговор (пересказ или дословно) или переписка. */
export type RecallItem = {
  kind: 'note' | 'talk' | 'chat';
  title: string;
  /** дд.мм.гггг; пусто, если источник даты не дал. */
  date: string;
  text: string;
};

export type DocumentResult =
  | { status: 'accepted'; docId: string; title: string; specialist?: string }
  | { status: 'rejected'; reason: 'no_title' };

export const backend = {
  ask: (callId: string, specialist: string, question: string) =>
    post<AskResult>('ask', { callId, specialist, question }),
  document: (callId: string, title: string, instructions: string, specialist?: string) =>
    post<DocumentResult>('document', { callId, title, instructions, specialist }),
  /**
   * Итоги звонка. `ending` — чем он кончился: причина ухода участника от
   * LiveKit и причина закрытия сессии. Необязательное: бэкенд прежней версии
   * поле проигнорирует, а разбор на его стороне неизвестное за прощание не
   * выдаёт (src/voice-call/end-reason.ts). `participants` — только у встречи.
   */
  complete: (
    callId: string,
    transcript: TranscriptEntry[],
    usage: CallUsage,
    ending?: { disconnect?: string; close?: string },
    participants?: MeetingParticipant[],
  ) => post<{ ok: true }>('complete', { callId, transcript, usage, ending, participants }),
  // Прогресс-флаш транскрипта во время звонка: сбой Realtime API / пересоздание сессии
  // не теряют уже сказанное. Не финализирует — бэкенд стейджит keep-longest (owner 2026-09-01).
  // Список участников едет и здесь: оборвётся встреча до complete — он не пропадёт.
  progress: (callId: string, transcript: TranscriptEntry[], participants?: MeetingParticipant[]) =>
    post<{ ok: true }>('progress', { callId, transcript, participants }),
  failed: (callId: string, reason: string) =>
    post<{ ok: true }>('failed', { callId, reason }),
  meetingFirstHuman: (callId: string) =>
    post<{ ok: true }>('meeting-first-human', { callId }),
  /**
   * Сообщить бэкенду адрес своего вебсокета, чтобы он создал бота Attendee.
   *
   * Порт свой на задание (AttendeeAudioHub), и до этого момента его не знает
   * никто, кроме нас самих, — поэтому вызов идёт в эту сторону, а не бэкенд
   * заранее решает адрес. `true` только при status:'ok': это значит, что
   * есть смысл ждать подключения; на любой другой исход (в т.ч. сетевой сбой,
   * пойманный вызывающим через .catch) ждать уже незачем.
   */
  /**
   * Написать в чат встречи. `sent: false` — сообщение НЕ ушло.
   *
   * Ошибку не глотаем и здесь: вызывающий обязан сказать правду вслух.
   */
  meetingChat: (callId: string, text: string) =>
    post<{ sent: boolean }>('meeting-chat', { callId, text }),
  /**
   * Свежее «сейчас и сегодня» посреди звонка.
   *
   * Системный промпт Realtime ставится один раз на старте, поэтому длинный
   * разговор живёт с замороженным снимком дня. Досылать обновление в контекст
   * нельзя — updateChatCtx замещает его целиком (см. agent.ts:244), — поэтому
   * модель берёт свежее сама, когда оно ей понадобилось.
   */
  schedule: (callId: string) => post<{ text: string }>('schedule', { callId }),
  /** Заметка в «Заметки» пользователя. Возвращается сразу, текст сочиняется фоном. */
  note: (callId: string, title: string, instructions: string, append?: boolean) =>
    post<{ status: 'accepted'; title: string } | { status: 'rejected'; reason: string }>(
      'note', { callId, title, instructions, append }),
  calendarAdd: (callId: string, text: string) =>
    post<{ status: 'created' | 'clarify' | 'chat' | 'error'; question?: string; title?: string;
           whenText?: string; kind?: string; error?: string }>(
      'calendar-add', { callId, text }),
  /**
   * Вспомнить записанное: заметки человека и резюме его прошлых разговоров.
   *
   * ⚠️ Пользователя сюда НЕ передаём: бэкенд берёт его из самого звонка.
   * Аргументом его подменил бы кто угодно, у кого есть наша подпись.
   */
  recall: (callId: string, query: string, kind?: 'note' | 'talk' | 'chat') =>
    post<{ items: RecallItem[] }>('recall', { callId, query, kind }),
  meetBot: (callId: string, wsUrl: string) =>
    post<{ status: 'ok' | 'failed' }>('meet-bot', { callId, wsUrl }).then((r) => r.status === 'ok'),
};
