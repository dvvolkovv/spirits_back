import { EventEmitter } from 'events';
import * as http from 'http';
import { AddressInfo } from 'net';
import { Logger } from '@nestjs/common';
import { WebSocket } from 'ws';
import { JwtService } from '../common/services/jwt.service';
import { LanguageService } from '../common/services/language.service';
import { SpeechkitSttService } from './speechkit-stt.service';
import {
  attachVoiceWs,
  handleConnection,
  LANGUAGE_RESOLVE_TIMEOUT_MS,
  VOICE_WS_MAX_PAYLOAD,
  VOICE_WS_MAX_PENDING_BYTES,
} from './voice-ws';

/// Голосовой шлюз слушает на языке профиля. Язык читается из базы уже после
/// апгрейда сокета, а клиент (voiceDictation.ts) шлёт аудио сразу, не дожидаясь
/// ready, — поэтому здесь же проверяется, что начало фразы не теряется.
function fakeWs() {
  const ws: any = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.sent = [] as any[];
  ws.send = jest.fn((raw: string) => ws.sent.push(JSON.parse(raw)));
  ws.close = jest.fn();
  return ws;
}

function fakeStt() {
  const handle = { push: jest.fn(), end: jest.fn() };
  const stt: any = { available: true, openStream: jest.fn(() => handle) };
  return { stt, handle };
}

const langs = (value: string | Promise<string> | (() => Promise<string>)) => ({
  resolveUserLanguage: jest.fn(() =>
    typeof value === 'string' ? Promise.resolve(value) : typeof value === 'function' ? value() : value,
  ),
});

describe('голосовой WebSocket: язык из профиля', () => {
  it('китайский профиль — lang_unsupported, сокет закрыт, стрим SpeechKit не открывается', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('zh'));
    expect(ws.sent).toEqual([{ type: 'error', message: 'lang_unsupported' }]);
    expect(ws.close).toHaveBeenCalled();
    expect(stt.openStream).not.toHaveBeenCalled();
  });

  it('английский профиль — стрим открыт на английском, потом ready', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    const languages = langs('en');
    await handleConnection(ws, 'u-1', stt, languages);
    expect(languages.resolveUserLanguage).toHaveBeenCalledWith('u-1');
    expect(stt.openStream).toHaveBeenCalledWith(expect.any(Object), 'en');
    expect(ws.sent).toEqual([{ type: 'ready' }]);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('язык не прочитался — русский', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs(() => Promise.reject(new Error('db down'))));
    expect(stt.openStream).toHaveBeenCalledWith(expect.any(Object), 'ru');
  });

  it('сервиса языков нет — русский', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, null);
    expect(stt.openStream).toHaveBeenCalledWith(expect.any(Object), 'ru');
  });

  it('база молчит — не дольше двух секунд, потом русский и предупреждение в лог', async () => {
    expect(LANGUAGE_RESOLVE_TIMEOUT_MS).toBeLessThanOrEqual(2000);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.useFakeTimers();
    try {
      const ws = fakeWs();
      const { stt } = fakeStt();
      const done = handleConnection(ws, 'u-1', stt, langs(new Promise<string>(() => {})));
      await jest.advanceTimersByTimeAsync(LANGUAGE_RESOLVE_TIMEOUT_MS);
      await done;
      expect(stt.openStream).toHaveBeenCalledWith(expect.any(Object), 'ru');
      expect(warn.mock.calls.some((c) => /u-1/.test(String(c[0])))).toBe(true);
    } finally {
      jest.useRealTimers();
      warn.mockRestore();
    }
  });

  it('язык прочитан быстро — предупреждения о таймауте нет', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      const { stt } = fakeStt();
      await handleConnection(fakeWs(), 'u-1', stt, langs('en'));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('буфер ожидания переполнен — сокет закрыт, стрим не открывается', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    let release!: (l: string) => void;
    const done = handleConnection(ws, 'u-1', stt, langs(new Promise<string>((r) => { release = r; })));
    const chunk = Buffer.alloc(VOICE_WS_MAX_PAYLOAD);
    for (let sent = 0; sent <= VOICE_WS_MAX_PENDING_BYTES; sent += chunk.length) ws.emit('message', chunk, true);
    expect(ws.close).toHaveBeenCalled();
    ws.emit('close');
    release('en');
    await done;
    expect(stt.openStream).not.toHaveBeenCalled();
  });

  it('сокет уже не OPEN к моменту открытия стрима — стрим не открывается', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    let release!: (l: string) => void;
    const done = handleConnection(ws, 'u-1', stt, langs(new Promise<string>((r) => { release = r; })));
    ws.readyState = WebSocket.CLOSING;
    release('en');
    await done;
    expect(stt.openStream).not.toHaveBeenCalled();
  });

  it('аудио и stop, пришедшие до определения языка, доходят до стрима по порядку', async () => {
    const ws = fakeWs();
    const { stt, handle } = fakeStt();
    let release!: (l: string) => void;
    const done = handleConnection(ws, 'u-1', stt, langs(new Promise<string>((r) => { release = r; })));
    const a = Buffer.from([1]);
    const b = Buffer.from([2]);
    ws.emit('message', a, true);
    ws.emit('message', b, true);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
    expect(stt.openStream).not.toHaveBeenCalled();
    release('de');
    await done;
    expect(handle.push.mock.calls.map((c) => c[0])).toEqual([a, b]);
    expect(handle.end).toHaveBeenCalledTimes(1);
    expect(handle.end.mock.invocationCallOrder[0]).toBeGreaterThan(handle.push.mock.invocationCallOrder[1]);
  });

  it('клиент ушёл, пока читался язык, — стрим не открывается', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    let release!: (l: string) => void;
    const done = handleConnection(ws, 'u-1', stt, langs(new Promise<string>((r) => { release = r; })));
    ws.emit('close');
    release('en');
    await done;
    expect(stt.openStream).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
  });

  it('после открытия стрима аудио идёт напрямую, закрытие сокета завершает стрим', async () => {
    const ws = fakeWs();
    const { stt, handle } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('fr'));
    const c = Buffer.from([3]);
    ws.emit('message', c, true);
    expect(handle.push).toHaveBeenCalledWith(c);
    ws.emit('close');
    expect(handle.end).toHaveBeenCalled();
  });

  it('SpeechKit не настроен — прежняя ошибка, язык даже не читается', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    stt.available = false;
    const languages = langs('en');
    await handleConnection(ws, 'u-1', stt, languages);
    expect(ws.sent).toEqual([{ type: 'error', message: 'voice not configured' }]);
    expect(languages.resolveUserLanguage).not.toHaveBeenCalled();
    expect(stt.openStream).not.toHaveBeenCalled();
  });
});

/// Клиент после stop ещё шлёт кадры, пока сервер не закроет сокет. Раньше они
/// шли в уже завершённый стрим, gRPC отвечал «write after end», и сессия
/// закрывалась с stt_error до финала SpeechKit: обрезался хвост фразы, а
/// короткая фраза без partial пропадала целиком.
describe('голосовой WebSocket: после stop', () => {
  it('аудио после stop в стрим не идёт', async () => {
    const ws = fakeWs();
    const { stt, handle } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('ru'));
    const a = Buffer.from([1, 0]);
    ws.emit('message', a, true);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
    ws.emit('message', Buffer.from([2, 0]), true);
    expect(handle.push.mock.calls.map((c) => c[0])).toEqual([a]);
    expect(handle.end).toHaveBeenCalledTimes(1);
  });

  it('stop до открытия стрима — кадры после него не копятся', async () => {
    const ws = fakeWs();
    const { stt, handle } = fakeStt();
    let release!: (l: string) => void;
    const done = handleConnection(ws, 'u-1', stt, langs(new Promise<string>((r) => { release = r; })));
    const a = Buffer.from([1, 0]);
    ws.emit('message', a, true);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'stop' })), false);
    ws.emit('message', Buffer.from([2, 0]), true);
    release('ru');
    await done;
    expect(handle.push.mock.calls.map((c) => c[0])).toEqual([a]);
    expect(handle.end).toHaveBeenCalledTimes(1);
  });
});

/// Жалоба 19.12.2026: на Android Chrome диктовка «через раз» — микрофон горит,
/// текста нет. По логу нельзя было отличить тишину с телефона от молчания
/// SpeechKit. Теперь на каждую сессию — одна строка итога.
describe('голосовой WebSocket: итог сессии в логе', () => {
  let log: jest.SpyInstance;
  beforeEach(() => { log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {}); });
  afterEach(() => log.mockRestore());

  const summaries = () => log.mock.calls.map((c) => String(c[0])).filter((s) => s.startsWith('dictation '));
  const pcm = (...samples: number[]) => {
    const b = Buffer.alloc(samples.length * 2);
    samples.forEach((s, i) => b.writeInt16LE(s, i * 2));
    return b;
  };
  const text = (obj: any) => Buffer.from(JSON.stringify(obj));

  it('одна строка: кадры, нулевые кадры, пик, partial, причина конца; текста речи нет', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('ru'));
    const cb = stt.openStream.mock.calls[0][0];
    ws.emit('message', pcm(0, 0, 0), true);
    ws.emit('message', pcm(100, -16384, 5), true);
    cb.onPartial('привет');
    ws.emit('close');
    const lines = summaries();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/u=u-1 /);
    expect(lines[0]).toMatch(/lang=ru /);
    expect(lines[0]).toMatch(/frames=2 zero=1 /);
    expect(lines[0]).toMatch(/peak=-6dBFS /);
    expect(lines[0]).toMatch(/partials=1 finals=0 /);
    expect(lines[0]).toMatch(/end=client_close/);
    expect(lines[0]).not.toMatch(/привет/);
  });

  it('из телефона пришли одни нули — peak=-inf', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('ru'));
    for (let i = 0; i < 3; i++) ws.emit('message', pcm(0, 0), true);
    ws.emit('close');
    expect(summaries()[0]).toMatch(/frames=3 zero=3 peak=-inf /);
    expect(summaries()[0]).toMatch(/partials=0 finals=0 first=- /);
  });

  it('кадры после stop считаются отдельно, финал от SpeechKit — end=done', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('ru'));
    const cb = stt.openStream.mock.calls[0][0];
    ws.emit('message', pcm(10), true);
    ws.emit('message', text({ type: 'stop' }), false);
    ws.emit('message', pcm(10), true);
    ws.emit('message', pcm(10), true);
    cb.onFinal('итог');
    cb.onEnd();
    ws.emit('close');
    expect(summaries()[0]).toMatch(/frames=1 /);
    expect(summaries()[0]).toMatch(/afterStop=2 /);
    expect(summaries()[0]).toMatch(/finals=1 /);
    expect(summaries()[0]).toMatch(/end=done/);
  });

  it('ошибка SpeechKit — end=stt_error', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      const ws = fakeWs();
      const { stt } = fakeStt();
      await handleConnection(ws, 'u-1', stt, langs('ru'));
      stt.openStream.mock.calls[0][0].onError(new Error('boom'));
      ws.emit('close');
      expect(summaries()[0]).toMatch(/end=stt_error/);
    } finally {
      warn.mockRestore();
    }
  });

  it('error и close — строка всё равно одна', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('ru'));
    ws.emit('error', new Error('reset'));
    ws.emit('close');
    expect(summaries()).toHaveLength(1);
  });

  it('диагностика микрофона с клиента — в итоге: только известные поля, подпись короткая', async () => {
    const ws = fakeWs();
    const { stt } = fakeStt();
    await handleConnection(ws, 'u-1', stt, langs('ru'));
    ws.emit('message', text({
      type: 'diag', label: 'Headset earpiece "x"\n' + 'я'.repeat(200), muted: true, readyState: 'live',
      sampleRate: 48000, ctxRate: 44100, ctxState: 'running', echoCancellation: true, secret: 'nope',
    }), false);
    ws.emit('message', text({ type: 'diag', event: 'mute' }), false);
    ws.emit('message', text({ type: 'diag', event: 'rm -rf' }), false);
    ws.emit('close');
    const line = summaries()[0];
    expect(line).toMatch(/muted=true/);
    expect(line).toMatch(/sampleRate=48000/);
    expect(line).toMatch(/ctxRate=44100/);
    expect(line).toMatch(/ctxState=running/);
    expect(line).toMatch(/events=mute(?! rm)/);
    expect(line).not.toMatch(/secret|nope|rm -rf/);
    const label = line.match(/label="([^"]*)"/)?.[1] ?? '';
    expect(label.startsWith('Headset earpiece')).toBe(true);
    expect(label.length).toBeLessThanOrEqual(60);
    expect(line).not.toMatch(/\n/);
  });
});

describe('голосовой WebSocket: живой сервер', () => {
  let server: http.Server;
  let stt: any;
  let handle: { push: jest.Mock; end: jest.Mock };
  let url: string;
  let clients: WebSocket[] = [];
  /** Клиент, которого afterEach закроет, даже если тест упал на полпути. */
  const open = (u: string) => {
    const c = new WebSocket(u);
    c.on('error', () => {});
    clients.push(c);
    return c;
  };

  beforeEach(async () => {
    clients = [];
    ({ stt, handle } = fakeStt());
    server = http.createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const deps = new Map<any, any>([
      [JwtService, { verifyAccess: (t: string) => { if (t !== 'good') throw new Error('bad'); return { userId: 'u-1' }; } }],
      [SpeechkitSttService, stt],
      [LanguageService, langs('en')],
    ]);
    attachVoiceWs({ get: (cls: any) => deps.get(cls), getHttpServer: () => server } as any);
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/voice/stream?token=good`;
  });

  afterEach(async () => {
    for (const c of clients) c.terminate();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  /** Подключиться и дождаться ready. */
  const connect = async () => {
    const client = open(url);
    await new Promise<void>((resolve, reject) => {
      client.on('message', (d) => { if (JSON.parse(String(d)).type === 'ready') resolve(); });
      client.on('error', reject);
    });
    return client;
  };

  it('фрейм как у ворклета (100 мс PCM) доходит до стрима', async () => {
    const client = await connect();
    const frame = Buffer.alloc(3200, 1);
    client.send(frame);
    await new Promise((r) => setTimeout(r, 50));
    expect(handle.push).toHaveBeenCalledWith(frame);
    expect(stt.openStream).toHaveBeenCalledWith(expect.any(Object), 'en');
    client.terminate();
  });

  it('фрейм больше потолка — сервер рвёт соединение с кодом 1009, до стрима не доходит', async () => {
    const client = await connect();
    const closed = new Promise<number>((r) => client.on('close', (code) => r(code)));
    client.send(Buffer.alloc(VOICE_WS_MAX_PAYLOAD + 1));
    expect(await closed).toBe(1009);
    expect(handle.push).not.toHaveBeenCalled();
  });

  it('без верного токена — 401 до апгрейда', async () => {
    const client = open(url.replace('token=good', 'token=bad'));
    const status = await new Promise<number>((r) => client.on('unexpected-response', (_req, res) => r(res.statusCode || 0)));
    expect(status).toBe(401);
  });
});
