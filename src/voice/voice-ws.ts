import { INestApplication, Logger } from '@nestjs/common';
import { WebSocketServer, WebSocket } from 'ws';
import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { JwtService } from '../common/services/jwt.service';
import { DEFAULT_LANGUAGE, LanguageService } from '../common/services/language.service';
import { SpeechkitSttService, SttStreamHandle, isSttLanguageSupported } from './speechkit-stt.service';

const WS_PATH = '/voice/stream';
const logger = new Logger('VoiceWs');

/** Сколько ждать язык из профиля, прежде чем слушать на языке по умолчанию. */
export const LANGUAGE_RESOLVE_TIMEOUT_MS = 2000;

/**
 * Потолок одного фрейма. Ворклет шлёт 100 мс PCM16/16 кГц — 3200 байт;
 * 64 КБ — запас в двадцать раз. Без потолка ws принимал фрейм до 100 МБ.
 */
export const VOICE_WS_MAX_PAYLOAD = 64 * 1024;

/**
 * Потолок аудио, накопленного до открытия стрима (пока читается язык).
 * За LANGUAGE_RESOLVE_TIMEOUT_MS честный клиент шлёт около 64 КБ; больше
 * мегабайта — не речь, сокет закрывается.
 */
export const VOICE_WS_MAX_PENDING_BYTES = 1024 * 1024;

type LanguageResolver = Pick<LanguageService, 'resolveUserLanguage'>;

/**
 * Диагностика микрофона, которую присылает клиент ({ type: 'diag', ... }).
 * Берутся только эти поля; остальное отбрасывается, чтобы в лог не попало лишнее.
 */
const DIAG_FIELDS: Readonly<Record<string, 'bool' | 'num' | 'str'>> = {
  label: 'str', muted: 'bool', enabled: 'bool', readyState: 'str',
  sampleRate: 'num', channelCount: 'num', echoCancellation: 'bool', noiseSuppression: 'bool', autoGainControl: 'bool',
  ctxRate: 'num', ctxState: 'str', visibility: 'str', inputs: 'num',
};
const DIAG_EVENTS = new Set(['mute', 'unmute', 'ended', 'hidden', 'visible']);
const DIAG_MAX_EVENTS = 20;
const DIAG_LABEL_MAX = 60;
const DIAG_STR_MAX = 16;

const dbfs = (v: number) => (v > 0 ? `${Math.round(20 * Math.log10(v / 32768))}dBFS` : '-inf');

/**
 * Итог одной сессии диктовки — одна строка в лог при закрытии сокета.
 * По ней видно, слала ли страница звук (frames, zero, peak), отвечал ли
 * SpeechKit (partials, first) и чем всё кончилось (end). Текст речи не пишется.
 * Жалоба 19.12.2026 «на Android через раз — микрофон горит, текста нет»
 * упёрлась в то, что тишину с телефона нельзя было отличить от молчания SpeechKit.
 */
export class DictationStats {
  private readonly startedAt = Date.now();
  lang = '-';
  private frames = 0;
  private zeroFrames = 0;
  private afterStop = 0;
  private peak = 0;
  private sumSq = 0;
  private samples = 0;
  private partials = 0;
  private finals = 0;
  private firstTextMs: number | null = null;
  private stopMs: number | null = null;
  private endReason: string | null = null;
  private readonly diag: Record<string, string> = {};
  private readonly events: string[] = [];

  private elapsed(): number { return Date.now() - this.startedAt; }

  audio(chunk: Buffer): void {
    this.frames += 1;
    const n = chunk.length >> 1;
    let silent = true;
    for (let i = 0; i < n; i++) {
      const s = chunk.readInt16LE(i * 2);
      if (s !== 0) silent = false;
      const a = Math.abs(s);
      if (a > this.peak) this.peak = a;
      this.sumSq += s * s;
    }
    this.samples += n;
    if (silent) this.zeroFrames += 1;
  }

  droppedAfterStop(): void { this.afterStop += 1; }

  stop(): void { if (this.stopMs === null) this.stopMs = this.elapsed(); }

  text(kind: 'partial' | 'final'): void {
    if (kind === 'partial') this.partials += 1; else this.finals += 1;
    if (this.firstTextMs === null) this.firstTextMs = this.elapsed();
  }

  /** Причина конца; первая названная побеждает (stt_error, потом close — это stt_error). */
  finish(reason: string): void { if (this.endReason === null) this.endReason = reason; }

  clientDiag(msg: any): void {
    if (typeof msg?.event === 'string' && DIAG_EVENTS.has(msg.event) && this.events.length < DIAG_MAX_EVENTS) {
      this.events.push(msg.event);
    }
    for (const [key, kind] of Object.entries(DIAG_FIELDS)) {
      const v = msg?.[key];
      if (kind === 'bool' && typeof v === 'boolean') this.diag[key] = String(v);
      else if (kind === 'num' && typeof v === 'number' && Number.isFinite(v)) this.diag[key] = String(Math.round(v));
      else if (kind === 'str' && typeof v === 'string') {
        const clean = v.replace(/["\\\s]+/g, ' ').trim().slice(0, key === 'label' ? DIAG_LABEL_MAX : DIAG_STR_MAX);
        this.diag[key] = key === 'label' ? `"${clean}"` : clean;
      }
    }
  }

  line(userId: string): string {
    const rms = this.samples ? Math.sqrt(this.sumSq / this.samples) : 0;
    const ms = (v: number | null) => (v === null ? '-' : `${v}ms`);
    const parts = [
      `dictation u=${userId}`,
      `lang=${this.lang}`,
      `dur=${(this.elapsed() / 1000).toFixed(1)}s`,
      `frames=${this.frames} zero=${this.zeroFrames}`,
      `peak=${dbfs(this.peak)} rms=${dbfs(rms)}`,
      `partials=${this.partials} finals=${this.finals} first=${ms(this.firstTextMs)}`,
      `stop=${ms(this.stopMs)} afterStop=${this.afterStop}`,
      `end=${this.endReason ?? 'client_close'}`,
    ];
    for (const key of Object.keys(DIAG_FIELDS)) if (key in this.diag) parts.push(`${key}=${this.diag[key]}`);
    if (this.events.length) parts.push(`events=${this.events.join(',')}`);
    return parts.join(' ');
  }
}

/**
 * Поднимает WebSocket-шлюз потоковой диктовки поверх HTTP-сервера Nest.
 * Клиент (iOS Safari и пр.) шлёт LPCM16/16k/mono бинарными фреймами, получает
 * partial/final текст. Авторизация — JWT в query (?token=). STT не биллится.
 * Язык распознавания — из профиля (profile_data.language); языка без поддержки
 * SpeechKit — ответ { type: 'error', message: 'lang_unsupported' } и закрытие.
 */
export function attachVoiceWs(app: INestApplication): void {
  const jwt = app.get(JwtService, { strict: false });
  const stt = app.get(SpeechkitSttService, { strict: false });
  let languages: LanguageService | null = null;
  try { languages = app.get(LanguageService, { strict: false }); } catch {
    logger.warn('LanguageService недоступен — диктовка слушает на языке по умолчанию');
  }
  const server = app.getHttpServer();

  const wss = new WebSocketServer({ noServer: true, maxPayload: VOICE_WS_MAX_PAYLOAD });

  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    let pathname = '';
    try { pathname = new URL(req.url || '', 'http://localhost').pathname; } catch { pathname = ''; }
    if (pathname !== WS_PATH) return; // не наш путь — не трогаем (другие upgrade-листенеры разрулят)

    // Авторизация по JWT из query
    let userId: string | null = null;
    try {
      const token = new URL(req.url || '', 'http://localhost').searchParams.get('token') || '';
      const payload: any = jwt.verifyAccess(token);
      userId = payload?.userId || payload?.sub || null;
    } catch { userId = null; }

    if (!userId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      // Асинхронный обработчик: необработанный reject в Node 22 роняет процесс.
      handleConnection(ws, userId as string, stt, languages).catch((e: any) => {
        logger.error(`voice ws u=${userId}: ${e?.message}`);
        try { ws.close(); } catch {}
      });
    });
  });

  logger.log(`Voice WS attached at ${WS_PATH}`);
}

/** Язык профиля; при ошибке, пустом ответе или молчании базы — язык по умолчанию. */
async function resolveDictationLanguage(userId: string, languages?: LanguageResolver | null): Promise<string> {
  if (!languages) return DEFAULT_LANGUAGE;
  const TIMEOUT = Symbol('timeout');
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), LANGUAGE_RESOLVE_TIMEOUT_MS);
    });
    const lang = await Promise.race([languages.resolveUserLanguage(userId), timeout]);
    if (lang === TIMEOUT) {
      logger.warn(`dictation: язык профиля не прочитан за ${LANGUAGE_RESOLVE_TIMEOUT_MS} мс u=${userId} — слушаю на «${DEFAULT_LANGUAGE}»`);
      return DEFAULT_LANGUAGE;
    }
    return lang || DEFAULT_LANGUAGE;
  } catch {
    return DEFAULT_LANGUAGE;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleConnection(
  ws: WebSocket,
  userId: string,
  stt: SpeechkitSttService,
  languages?: LanguageResolver | null,
): Promise<void> {
  if (!stt.available) {
    ws.send(JSON.stringify({ type: 'error', message: 'voice not configured' }));
    ws.close();
    return;
  }

  const send = (obj: any) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

  // Язык читается из базы уже после апгрейда, а клиент (voiceDictation.ts)
  // шлёт аудио сразу при открытии сокета, не дожидаясь ready. Ранние фреймы
  // и stop копим до открытия стрима — иначе пропадёт начало фразы.
  // Кадры ПОСЛЕ stop отбрасываются: клиент шлёт их, пока сервер не закроет
  // сокет, а запись в завершённый стрим роняла сессию до финала SpeechKit.
  let handle: SttStreamHandle | null = null;
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let stopped = false;
  let gone = false;
  const stats = new DictationStats();

  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (gone) return;
    if (isBinary) {
      if (stopped) { stats.droppedAfterStop(); return; }
      stats.audio(data);
      if (handle) { handle.push(data); return; }
      pendingBytes += data.length;
      if (pendingBytes > VOICE_WS_MAX_PENDING_BYTES) {
        logger.warn(`dictation: до открытия стрима пришло больше ${VOICE_WS_MAX_PENDING_BYTES} байт u=${userId} — закрываю`);
        stats.finish('overflow');
        gone = true;
        pending.length = 0;
        try { ws.close(1009); } catch {}
        return;
      }
      pending.push(data);
      return;
    }
    // текстовый фрейм — управляющее сообщение
    try {
      const msg = JSON.parse(data.toString());
      if (msg?.type === 'stop' && !stopped) {
        stopped = true;
        stats.stop();
        handle?.end();
      } else if (msg?.type === 'diag') {
        stats.clientDiag(msg);
      }
    } catch { /* ignore */ }
  });

  const onGone = () => { gone = true; handle?.end(); };
  ws.on('close', () => { onGone(); logger.log(stats.line(userId)); });
  ws.on('error', onGone);

  const language = await resolveDictationLanguage(userId, languages);
  stats.lang = language;
  // Клиент ушёл или сокет уже закрывается, пока читался язык, — стрим не нужен.
  if (gone || ws.readyState !== WebSocket.OPEN) return;

  if (!isSttLanguageSupported(language)) {
    logger.log(`dictation: язык «${language}» без распознавания u=${userId}`);
    stats.finish('lang_unsupported');
    send({ type: 'error', message: 'lang_unsupported' });
    try { ws.close(); } catch {}
    return;
  }

  const opened = stt.openStream({
    onPartial: (text) => { stats.text('partial'); send({ type: 'partial', text }); },
    onFinal: (text) => { stats.text('final'); send({ type: 'final', text }); },
    onError: (err) => { stats.finish('stt_error'); logger.warn(`STT error u=${userId}: ${err.message}`); send({ type: 'error', message: 'stt_error' }); try { ws.close(); } catch {} },
    onEnd: () => { stats.finish('done'); send({ type: 'done' }); try { ws.close(); } catch {} },
  }, language);
  handle = opened;

  send({ type: 'ready' });

  for (const chunk of pending.splice(0)) opened.push(chunk);
  if (stopped) opened.end();
}
