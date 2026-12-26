import { fetchMediaBytes } from '../common/net/own-media';
import { TgBotService } from './tg-bot.service';
import { splitRelayReply } from './tg-relay-reply';
import { TG_LANGS, tgText } from './tg-i18n';

jest.mock('../common/net/own-media');

/**
 * Доставка хода через релей (спека 2026-12-25-tg-bot-via-relay, разделы 2 и
 * 5): картинки, видео и файлы хода — отдельно от текста; занятый вебом
 * разговор — честная строка, а не «сбой». Сам ход через handleChatMessage —
 * tg-bot.relay-wiring.spec.ts.
 */

const JOB = '0b8c3f2e-1111-4222-8333-944445555666';

function make() {
  // tg_bot_video_jobs: первичный ключ job_id — повторная вставка ничего не возвращает.
  const queued = new Set<string>();
  const pg = {
    query: jest.fn(async (sql: string, p?: any[]): Promise<{ rows: any[] }> => {
      if (/INSERT INTO tg_bot_video_jobs/.test(sql)) {
        if (queued.has(p![0])) return { rows: [] };
        queued.add(p![0]);
        return { rows: [{ job_id: p![0] }] };
      }
      return { rows: [] };
    }),
  };
  const grammy = {
    sendChatAction: jest.fn(async (..._a: any[]) => {}),
    sendDocument: jest.fn(async (..._a: any[]) => ({})),
    sendMessage: jest.fn(async (..._a: any[]) => ({})),
    editMessageText: jest.fn(async (..._a: any[]) => ({})),
  };
  const router = { persistTurnFailure: jest.fn(async (..._a: any[]) => {}) };
  const svc = new TgBotService(
    pg as any, {} as any, {} as any, {} as any, router as any, {} as any, {} as any, {} as any, {} as any,
    grammy as any, {} as any, {} as any, {} as any,
  );
  (svc as any).logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const photo = jest.spyOn(svc as any, 'sendPhotoFromUrl').mockResolvedValue(undefined);
  return { svc, pg, grammy, router, photo };
}
const CFG = { id: 'cfg-1', owner_user_id: 'u1', tg_chat_id: 777 } as any;
const MSG = { chat: { id: 777 }, message_id: 5 };
const videoRows = (pg: { query: jest.Mock }) =>
  pg.query.mock.calls.filter(([s]: any[]) => /INSERT INTO tg_bot_video_jobs/.test(s));

afterEach(() => jest.clearAllMocks());

describe('доставка хода релея', () => {
  it('картинка — фото, видео хода — в очередь бота, файл — документом с байтами', async () => {
    const { svc, pg, grammy, photo } = make();
    (fetchMediaBytes as jest.Mock).mockResolvedValue({ data: Buffer.from('XLSX'), contentType: 'application/octet-stream' });
    const parts = splitRelayReply('![](https://s3/a.png)\nГотово');
    await (svc as any).deliverRelayExtras(CFG, MSG, parts, [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }], [JOB], 'ru');
    expect(photo).toHaveBeenCalledWith(777, 'https://s3/a.png', { reply_to_message_id: 5 });
    expect(videoRows(pg).map((c: any[]) => c[1])).toEqual([[JOB, 777, 5, 'cfg-1']]);
    expect(grammy.sendMessage).toHaveBeenCalledWith(777, expect.stringContaining('Видео в очереди'), { reply_to_message_id: 5 });
    expect(grammy.sendDocument).toHaveBeenCalledWith(777, Buffer.from('XLSX'), 'plan.xlsx', { reply_to_message_id: 5 });
    // Предел документа Bot API — 50 МБ, а не 20 МБ вложений.
    expect((fetchMediaBytes as jest.Mock).mock.calls[0][1]).toMatchObject({ maxBytes: 50 * 1024 * 1024 });
  });

  it('метка [VIDEO_JOB:…] в тексте — не видео хода: в очередь не ставится', async () => {
    const { svc, pg, grammy } = make();
    const parts = splitRelayReply(`Вот прошлый ролик [VIDEO_JOB:${JOB}]`);
    await (svc as any).deliverRelayExtras(CFG, MSG, parts, [], [], 'ru');
    expect(videoRows(pg)).toHaveLength(0);
    expect(grammy.sendMessage).not.toHaveBeenCalled();
  });

  it('супергруппа после переезда (сообщения нет) — без ответа на сообщение', async () => {
    const { svc, pg, photo } = make();
    const moved = { chat: { id: -100900 }, message_id: undefined };
    await (svc as any).deliverRelayExtras(CFG, moved, splitRelayReply('![](https://s3/a.png)'), [], [JOB], 'ru');
    expect(photo).toHaveBeenCalledWith(-100900, 'https://s3/a.png', {});
    expect(videoRows(pg)[0][1]).toEqual([JOB, -100900, null, 'cfg-1']);
  });

  it('файл больше предела Telegram — ссылкой', async () => {
    const { svc, grammy } = make();
    (fetchMediaBytes as jest.Mock).mockRejectedValue(Object.assign(new Error('ответ больше допустимого'), { code: 'ERR_TOO_LARGE' }));
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), [{ name: 'big.zip', url: 'https://s3/big.zip' }], [], 'ru');
    expect(grammy.sendDocument).not.toHaveBeenCalled();
    expect(grammy.sendMessage).toHaveBeenCalledWith(777, 'big.zip: https://s3/big.zip', {});
  });

  it('прочий сбой отправки файла — сообщение в чат, а не тишина; остальные файлы уходят', async () => {
    const { svc, grammy } = make();
    (fetchMediaBytes as jest.Mock)
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ data: Buffer.from('CSV'), contentType: 'text/csv' });
    await (svc as any).deliverRelayExtras(
      CFG, MSG, splitRelayReply(''),
      [{ name: 'plan.xlsx', url: 'https://s3/plan.xlsx' }, { name: 'b.csv', url: 'https://s3/b.csv' }], [], 'ru',
    );
    expect(String(grammy.sendMessage.mock.calls[0][1])).toContain('plan.xlsx');
    expect(String(grammy.sendMessage.mock.calls[0][1])).not.toContain('ECONNRESET');
    expect(grammy.sendDocument).toHaveBeenCalledWith(777, Buffer.from('CSV'), 'b.csv', { reply_to_message_id: 5 });
  });

  it('сбой отправки фото — тоже строкой в чат (спека, раздел 2)', async () => {
    const { svc, grammy, photo } = make();
    photo.mockRejectedValueOnce(new Error('400 failed to get HTTP URL content'));
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply('![](https://s3/a.png)'), [], [], 'ru');
    expect(grammy.sendMessage).toHaveBeenCalledTimes(1);
    expect(String(grammy.sendMessage.mock.calls[0][1])).toMatch(/не удалось приложить/);
  });

  it('то же задание второй раз — «видео в очереди» одно: сообщение только при вставленной строке', async () => {
    const { svc, pg, grammy } = make();
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), [], [JOB, JOB], 'ru');
    await (svc as any).queueRelayVideos(CFG, MSG, [JOB], 'ru');
    expect(videoRows(pg)).toHaveLength(3);
    expect(videoRows(pg)[0][0]).toMatch(/RETURNING job_id/);
    expect(grammy.sendMessage.mock.calls.filter((c: any[]) => /Видео в очереди/.test(String(c[1])))).toHaveLength(1);
  });

  it('больше 10 файлов — 10 документами, остальные одной строкой со ссылками', async () => {
    const { svc, grammy } = make();
    (fetchMediaBytes as jest.Mock).mockResolvedValue({ data: Buffer.from('X'), contentType: 'application/pdf' });
    const files = Array.from({ length: 12 }, (_, i) => ({ name: `f${i + 1}.pdf`, url: `https://s3/f${i + 1}.pdf` }));
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), files, [], 'ru');
    expect(grammy.sendDocument).toHaveBeenCalledTimes(10);
    expect(grammy.sendDocument.mock.calls.map((c: any[]) => c[2])).toEqual(files.slice(0, 10).map((f) => f.name));
    expect(grammy.sendMessage).toHaveBeenCalledTimes(1);
    const [chat, text] = grammy.sendMessage.mock.calls[0];
    expect(chat).toBe(777);
    expect(text).toBe('f11.pdf: https://s3/f11.pdf\nf12.pdf: https://s3/f12.pdf');
  });

  it('больше 10 картинок — 10 фото, остальные ссылками в той же строке', async () => {
    const { svc, grammy, photo } = make();
    const md = Array.from({ length: 12 }, (_, i) => `![](https://s3/p${i + 1}.png)`).join('\n');
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(md), [], [], 'ru');
    expect(photo).toHaveBeenCalledTimes(10);
    expect(grammy.sendMessage).toHaveBeenCalledTimes(1);
    expect(grammy.sendMessage.mock.calls[0][1]).toBe('https://s3/p11.png\nhttps://s3/p12.png');
  });

  it('имя файла от модели: без переводов строк, не длиннее 120 знаков, расширение на месте; в журнале — в кавычках', async () => {
    const { svc, grammy } = make();
    const raw = `отчёт\nподделка строки журнала ${'я'.repeat(300)}.xlsx`;
    (fetchMediaBytes as jest.Mock)
      .mockResolvedValueOnce({ data: Buffer.from('X'), contentType: 'application/octet-stream' })
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    await (svc as any).deliverRelayExtras(
      CFG, MSG, splitRelayReply(''), [{ name: raw, url: 'https://s3/a' }, { name: raw, url: 'https://s3/b' }], [], 'ru',
    );
    const sentName = String(grammy.sendDocument.mock.calls[0][2]);
    expect(sentName).not.toMatch(/\n/);
    expect(sentName.length).toBeLessThanOrEqual(120);
    expect(sentName.endsWith('.xlsx')).toBe(true);
    expect(sentName.startsWith('отчёт подделка строки журнала')).toBe(true);
    const failure = String(grammy.sendMessage.mock.calls[0][1]);
    expect(failure).toContain(sentName);
    expect(failure.length).toBeLessThan(300);
    const warn = String(((svc as any).logger.warn as jest.Mock).mock.calls[0][0]);
    expect(warn).toContain(JSON.stringify(sentName));
    expect(warn).not.toMatch(/\n/);
  });

  it('имя файла: символы управления направлением (U+202E и др.) вырезаются', async () => {
    const { svc, grammy } = make();
    const rlo = String.fromCodePoint(0x202e);
    (fetchMediaBytes as jest.Mock).mockResolvedValue({ data: Buffer.from('X'), contentType: 'application/octet-stream' });
    await (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), [{ name: `photo${rlo}gpj.exe`, url: 'https://s3/x' }], [], 'ru');
    const sentName = String(grammy.sendDocument.mock.calls[0][2]);
    expect(sentName).not.toContain(rlo);
    expect(sentName).toBe('photogpj.exe');
  });

  it('видео: сбой записи задания не роняет доставку файлов', async () => {
    const { svc, pg, grammy } = make();
    pg.query.mockRejectedValueOnce(new Error('db down'));
    (fetchMediaBytes as jest.Mock).mockResolvedValue({ data: Buffer.from('X'), contentType: 'application/pdf' });
    await expect(
      (svc as any).deliverRelayExtras(CFG, MSG, splitRelayReply(''), [{ name: 'a.pdf', url: 'https://s3/a.pdf' }], [JOB], 'ru'),
    ).resolves.toBeUndefined();
    expect(grammy.sendDocument).toHaveBeenCalledTimes(1);
  });
});

describe('подпись статуса инструмента', () => {
  it('незнакомый mcp__* — общая строка, без сырого имени', () => {
    for (const lang of ['ru', 'en', 'zh']) {
      const label = TgBotService.toolStatusLabel('mcp__talerid__wallet_balance', lang);
      expect(label).toBe(tgText(lang, 'tool_generic'));
      expect(label).not.toContain('mcp__');
    }
  });

  it('известные инструменты и не-MCP — как раньше', () => {
    expect(TgBotService.toolStatusLabel('mcp__linkeon__generate_image', 'ru')).toBe(tgText('ru', 'tool_image'));
    expect(TgBotService.toolStatusLabel('mcp__linkeon__generate_video', 'ru')).toBe(tgText('ru', 'tool_video'));
    expect(TgBotService.toolStatusLabel('mcp__products__manage_product', 'ru')).toBe(tgText('ru', 'tool_products'));
    expect(TgBotService.toolStatusLabel('Bash', 'ru')).toBe(tgText('ru', 'tool_bash'));
    expect(TgBotService.toolStatusLabel('SomethingElse', 'ru')).toBe('⚙️ SomethingElse...');
  });
});

describe('строки хода через релей: новые ключи', () => {
  it.each(TG_LANGS)('%s: «Готово.» и «работаю с инструментами» есть и не русские вне ru', (lang) => {
    for (const key of ['relay_done_no_text', 'tool_generic'] as const) {
      const t = tgText(lang, key);
      expect(t.length).toBeGreaterThan(1);
      if (lang !== 'ru') expect(t).not.toMatch(/[а-яё]/i);
    }
  });
});

describe('разговор занят — не «сбой»', () => {
  it('личка занята вебом: статус объясняет про веб-чат, след в истории закрывает детектор молчания', async () => {
    const { svc, grammy, router } = make();
    await (svc as any).notifyWebBusy(CFG, 777, 42, 'ru');
    expect(grammy.editMessageText).toHaveBeenCalledWith(777, 42, expect.stringContaining('веб-чате'));
    expect(router.persistTurnFailure).toHaveBeenCalledWith(CFG, expect.stringContaining('веб-чат'));
  });

  it('группа: обычное «минутку», без упоминания веб-чата; без статуса — новым сообщением', async () => {
    const { svc, grammy, router } = make();
    const group = { ...CFG, tg_chat_id: '-100500' };
    await (svc as any).notifyWebBusy(group, -100500, null, 'ru');
    const [, text] = grammy.sendMessage.mock.calls[0];
    expect(text).toMatch(/Минутку/);
    expect(text).not.toMatch(/веб-чате/);
    expect(String(router.persistTurnFailure.mock.calls[0][1])).not.toMatch(/веб-чат/);
  });

  it('сбой Telegram и базы — не бросает', async () => {
    const { svc, grammy, router } = make();
    grammy.editMessageText.mockRejectedValueOnce(new Error('message to edit not found'));
    router.persistTurnFailure.mockRejectedValueOnce(new Error('db down'));
    await expect((svc as any).notifyWebBusy(CFG, 777, 42, 'ru')).resolves.toBeUndefined();
  });
});
