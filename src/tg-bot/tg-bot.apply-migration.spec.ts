import { TgBotService } from './tg-bot.service';

/** Сервис без конструктора: только журнал и pg — applyMigration больше ничего не трогает. */
function make(query: jest.Mock) {
  const svc: any = Object.create(TgBotService.prototype);
  svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  svc.pg = { query };
  return svc;
}
const messages = (svc: any) =>
  [...svc.logger.log.mock.calls, ...svc.logger.warn.mock.calls, ...svc.logger.error.mock.calls].map((c: any[]) => String(c[0]));

describe('applyMigration бота: журнал говорит, что случилось', () => {
  it('применилась — одна попытка и строка applied', async () => {
    const svc = make(jest.fn(async () => ({ rows: [] })));
    await svc.applyMigration('005_tg_bot_settings.sql');
    expect(svc.pg.query).toHaveBeenCalledTimes(1);
    expect(svc.logger.log).toHaveBeenCalledWith(expect.stringMatching(/005_tg_bot_settings\.sql applied/));
  });

  // Файл есть, а SQL упал: «not found, skipping» уводил разбор в поиск
  // потерянного файла вместо ошибки в базе.
  it('упала — в журнале «failed», а не «not found»', async () => {
    const svc = make(jest.fn(async () => { throw new Error('lock timeout'); }));
    await svc.applyMigration('005_tg_bot_settings.sql');
    expect(messages(svc).some((m) => /not found/.test(m))).toBe(false);
    expect(svc.logger.error).toHaveBeenLastCalledWith(expect.stringMatching(/005_tg_bot_settings\.sql.*failed/));
  });

  it('файла нет — по-прежнему «not found, skipping», в базу не ходим', async () => {
    const svc = make(jest.fn());
    await svc.applyMigration('999_tg_bot_nope.sql');
    expect(svc.pg.query).not.toHaveBeenCalled();
    expect(svc.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/999_tg_bot_nope\.sql not found, skipping/));
  });
});
