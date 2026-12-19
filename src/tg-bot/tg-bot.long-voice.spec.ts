import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TgBotService } from './tg-bot.service';
import { TELEGRAM_TEXT_LIMIT } from './tg-text-split';

/**
 * Длинные голосовые в Telegram-боте (жалоба владельца 19.12.2026, Роман в группе).
 *
 * 1. «Надиктовал длинное сообщение, а он обрезал его на слове рекомендац…».
 *    Расшифровка была целой (2176 символов) и целиком ушла ассистенту, а эхо
 *    «🎙️ «…»» резалось на 1024 символах (ECHO_MAX_CHARS) — человек видел
 *    огрызок и думал, что бот его не дослушал.
 * 2. «Через раз отвечает голосом». Весь ответ уходил в OpenAI TTS одним куском,
 *    а он принимает не больше 4096 символов: 400 string_too_long, и ответ молча
 *    уходил текстом. В тот день так было четыре раза — все ответы длиннее ~4,2 тыс.
 */

const quiet = { error: () => {}, warn: () => {}, log: () => {}, debug: () => {} };
const TTS_LIMIT = 4096;

/** Связный русский текст нужной длины: фразы с точками, абзацы через пустую строку. */
function speechOf(chars: number): string {
  const parts: string[] = [];
  let len = 0;
  for (let i = 1; len < chars; i++) {
    const s = `Фраза ${i}: сублимированная клубника, рекомендации по экспорту и цены на полках.` + (i % 6 === 0 ? '\n\n' : ' ');
    parts.push(s);
    len += s.length;
  }
  return parts.join('').slice(0, chars).trim();
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const unescapeHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const turnDirs: string[] = [];
afterAll(() => {
  for (const d of turnDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeTurn(opts: { replyText: string; transcript?: string; voiceMode?: string; failSynthAt?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-long-voice-'));
  turnDirs.push(dir);
  const grammy = {
    getBotUserId: jest.fn(async () => 999),
    sendChatAction: jest.fn(async () => {}),
    sendMessage: jest.fn(async (..._a: any[]) => ({ message_id: 55 })),
    sendVoice: jest.fn(async (..._a: any[]) => ({ message_id: 56 })),
    editMessageText: jest.fn(async () => {}),
    deleteMessage: jest.fn(async () => {}),
    sendDocument: jest.fn(async (..._a: any[]) => ({})),
  };
  const pg = {
    query: jest.fn(async () => ({ rows: [] })),
    tryAdvisoryLock: jest.fn(async () => ({ release: jest.fn(async () => {}) })),
  };
  const router = {
    shouldRespond: jest.fn(async () => true),
    isExplicitlyAddressed: jest.fn(() => true),
    persistUserMessage: jest.fn(async (..._a: any[]) => {}),
    markAnswerExpected: jest.fn(async () => {}),
    onlySpeakerIs: jest.fn(async () => false),
    generateReply: jest.fn(async (..._a: any[]) => ({ text: opts.replyText, costUsd: 0.01 })),
    persistAssistantReply: jest.fn(async (..._a: any[]) => {}),
    consolidateAfterReply: jest.fn(async () => {}),
    persistTurnFailure: jest.fn(async () => {}),
    ownerLanguage: jest.fn(async () => 'ru'),
  };
  let synthCalls = 0;
  const voice = {
    transcribe: jest.fn(async (..._a: any[]) => opts.transcript ?? ''),
    // Как OpenAI TTS: вход длиннее 4096 символов — 400 string_too_long.
    synthesize: jest.fn(async (text: string) => {
      synthCalls += 1;
      if (Array.from(text).length > TTS_LIMIT) throw new Error('400 string_too_long: at most 4096 characters');
      if (opts.failSynthAt === synthCalls) throw new Error('503 tts unavailable');
      return { buffer: Buffer.from(text.slice(0, 24)), costUsd: (text.length / 1_000_000) * 15 };
    }),
  };
  const billing = {
    getBalance: jest.fn(async () => 100000),
    tokensForTurn: jest.fn((..._a: any[]) => 36),
    deduct: jest.fn(async () => 99964),
    alertIfExpensiveTurn: jest.fn(async () => {}),
    clearZeroBalanceFlag: jest.fn(async () => {}),
    checkBalanceAlerts: jest.fn(async () => {}),
    clearOwnerZeroBalanceDm: jest.fn(async () => {}),
  };
  const svc = new TgBotService(
    pg as any, { getLinkeonIdByTgUserId: jest.fn(async () => null) } as any, null as any,
    { moveToChat: jest.fn(async () => true) } as any, router as any, voice as any, billing as any,
    { tryHandle: jest.fn(async () => false) } as any, { tryHandleLink: jest.fn(async () => false) } as any,
    grammy as any, null as any, null as any,
    { handleCaseCommand: jest.fn(async () => false), handleReplyEdit: jest.fn(async () => false) } as any,
    { recordTurn: jest.fn(async (..._a: any[]) => {}) } as any,
  );
  (svc as any).logger = quiet;
  jest.spyOn(svc as any, 'chatWorkspace').mockReturnValue(dir);
  jest.spyOn(svc as any, 'scanSandboxOutputs').mockReturnValue([]);
  jest.spyOn(svc as any, 'deliverOutgoingMarkers').mockResolvedValue(undefined);
  const cfg: any = {
    id: 'cfg-lv', owner_user_id: 'u-owner', tg_chat_id: '-4003', display_name: 'Роман',
    voice_reply_mode: opts.voiceMode ?? 'always', addressing_mode: 'always', status: 'active', last_reply_at: null,
  };
  const msg: any = opts.transcript !== undefined
    ? { chat: { id: -4003, type: 'group' }, from: { id: 7 }, message_id: 1, voice: { file_id: 'v1', duration: 180 } }
    : { chat: { id: -4003, type: 'group' }, from: { id: 7 }, message_id: 1, text: 'Роман, расскажи подробно' };
  return { svc, grammy, voice, router, billing, cfg, msg };
}

/** Сообщения-эхо расшифровки: всё, что бот отправил с микрофоном в начале. */
const echoCalls = (grammy: any) => grammy.sendMessage.mock.calls.filter((c: any[]) => String(c[1]).startsWith('🎙️'));

describe('эхо расшифровки голосового — целиком', () => {
  it('расшифровка в 2176 символов показана вся, без «…» на середине слова', async () => {
    const transcript = speechOf(2176);
    const { svc, grammy, cfg, msg } = makeTurn({ replyText: 'Понял.', transcript, voiceMode: 'off' });
    await (svc as any).handleChatMessage(msg, cfg);
    const echoes = echoCalls(grammy);
    expect(echoes).toHaveLength(1);
    const [, text, options] = echoes[0];
    expect(text).toBe(`🎙️ <i>«${transcript}»</i>`);
    expect(options).toMatchObject({ reply_to_message_id: 1, parse_mode: 'HTML' });
  });

  it('очень длинная расшифровка — несколькими сообщениями: ничего не потеряно, каждое в лимите, цитата у первого', async () => {
    const transcript = speechOf(9000);
    const { svc, grammy, cfg, msg } = makeTurn({ replyText: 'Понял.', transcript, voiceMode: 'off' });
    await (svc as any).handleChatMessage(msg, cfg);
    const echoes = echoCalls(grammy);
    expect(echoes.length).toBeGreaterThanOrEqual(3);
    const bodies: string[] = [];
    echoes.forEach(([, text, options]: any[], i: number) => {
      // Длина сырого HTML в лимите — иначе клиент разрезал бы разметку посередине тега.
      expect(String(text).length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
      const m = String(text).match(/^🎙️ <i>«([\s\S]*)»<\/i>$/);
      expect(m).not.toBeNull();
      bodies.push(unescapeHtml(m![1]));
      expect(options.parse_mode).toBe('HTML');
      if (i === 0) expect(options.reply_to_message_id).toBe(1);
      else expect(options.reply_to_message_id).toBeUndefined();
    });
    expect(norm(bodies.join(' '))).toBe(norm(transcript));
  });
});

describe('голосовой ответ длиннее лимита TTS', () => {
  it('озвучен целиком — несколько голосовых по ≤ 4096, по порядку; текст отдельно; ход голосовой', async () => {
    const reply = speechOf(9500);
    const { svc, grammy, voice, router, billing, cfg, msg } = makeTurn({ replyText: reply });
    await (svc as any).handleChatMessage(msg, cfg);

    const inputs = voice.synthesize.mock.calls.map((c: any[]) => String(c[0]));
    expect(inputs.length).toBeGreaterThanOrEqual(3);
    for (const t of inputs) expect(Array.from(t).length).toBeLessThanOrEqual(TTS_LIMIT);
    expect(norm(inputs.join(' '))).toBe(norm(TgBotService.speechText(reply)));

    expect(grammy.sendVoice).toHaveBeenCalledTimes(inputs.length);
    grammy.sendVoice.mock.calls.forEach(([, buf, options]: any[], i: number) => {
      expect(String(buf)).toBe(inputs[i].slice(0, 24));
      expect(options.caption).toBeUndefined();
      if (i === 0) expect(options.reply_to_message_id).toBe(1);
      else expect(options.reply_to_message_id).toBeUndefined();
    });

    expect(grammy.sendMessage.mock.calls.some((c: any[]) => c[1] === reply)).toBe(true);
    expect(router.persistAssistantReply.mock.calls[0][2]).toBe('voice_reply');
    const ttsUsd = inputs.reduce((s: number, t: string) => s + (t.length / 1_000_000) * 15, 0);
    expect(billing.tokensForTurn.mock.calls[0][1]).toBeCloseTo(ttsUsd, 10);
  });

  it('одна из частей не синтезировалась — ответ текстом, обрывка голоса нет', async () => {
    const reply = speechOf(9500);
    const { svc, grammy, router, cfg, msg } = makeTurn({ replyText: reply, failSynthAt: 2 });
    await (svc as any).handleChatMessage(msg, cfg);
    expect(grammy.sendVoice).not.toHaveBeenCalled();
    expect(grammy.sendMessage.mock.calls.some((c: any[]) => c[1] === reply)).toBe(true);
    expect(router.persistAssistantReply.mock.calls[0][2]).toBe('text');
  });

  it('короткий ответ — как раньше: одно голосовое с подписью', async () => {
    const { svc, grammy, voice, cfg, msg } = makeTurn({ replyText: 'Коротко и ясно.' });
    await (svc as any).handleChatMessage(msg, cfg);
    expect(voice.synthesize).toHaveBeenCalledTimes(1);
    expect(grammy.sendVoice).toHaveBeenCalledTimes(1);
    expect(grammy.sendVoice.mock.calls[0][2]).toMatchObject({ reply_to_message_id: 1, caption: 'Коротко и ясно.' });
  });
});
