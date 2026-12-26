import { fetchMediaBytes } from '../common/net/own-media';
import { TgBotService } from './tg-bot.service';
import { splitRelayReply } from './tg-relay-reply';

jest.mock('../common/net/own-media');

/**
 * Доставка хода через релей (спека 2026-12-25-tg-bot-via-relay, разделы 2 и
 * 5): картинки, видео и файлы хода — отдельно от текста; занятый вебом
 * разговор — честная строка, а не «сбой». Сам ход через handleChatMessage —
 * tg-bot.relay-wiring.spec.ts.
 */

const JOB = '0b8c3f2e-1111-4222-8333-944445555666';

function make() {
  const pg = { query: jest.fn(async (_sql: string, _p?: any[]) => ({ rows: [] })) };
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
