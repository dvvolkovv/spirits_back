import { CalendarService, CalendarSourcesUnavailable } from './calendar.service';
import { YandexCalDavConnector } from './caldav';
import { ExchangeEwsConnector } from './exchange';
import { encryptSecret } from './crypto';

/**
 * ⚠️ Дефект владельца 28.12.2026: «в пикселе нет рабочего расписания из Outlook», и —
 * главное — «нет сообщения об ошибке». Пропущено два совещания.
 *
 * Заслон на этот случай в системе УЖЕ БЫЛ: `TripService.getState` опрашивает источники
 * через `allSettled` и обязан НАЗВАТЬ упавший в `degraded` (урок 11.10.2026, TalerID 429).
 * Но календарь был единственным источником, который не умел падать: `CalendarService`
 * глушил каждый свой подысточник своим `try/catch`, а `ExchangeEwsConnector.listEvents`
 * возвращал `[]` вообще без записи в журнал. Обещание всегда «исполнено» → заслон слеп,
 * экран показывает пустой день.
 *
 * Правило: подысточник, который не ответил, обязан быть НАЗВАН человеку поимённо
 * («Рабочий Outlook», не «Календарь») — иначе человек не знает, что именно чинить.
 * При этом то, что ДОШЛО от остальных, он всё равно обязан увидеть.
 */
describe('CalendarService: упавший подысточник назван, остальные события доходят', () => {
  const KEY = '0123456789abcdef0123456789abcdef';
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = KEY; });
  afterEach(() => jest.restoreAllMocks());

  const soon = () => new Date(Date.now() + 2 * 3_600_000).toISOString();

  /** pg, у которого есть и личный (Яндекс), и рабочий (Exchange) календари. */
  function pgWithBoth() {
    return {
      query: jest.fn(async (sql: string) => {
        const s = String(sql);
        if (s.includes('SELECT state FROM user_id')) return { rows: [{ state: 'active' }] };
        if (s.includes("provider='yandex'")) {
          return { rows: [{ base_url: 'https://caldav.yandex.ru/', username: 'me@yandex.ru', secret_enc: encryptSecret('pw'), collection_url: null, todo_collection_url: null }] };
        }
        if (s.includes("provider='exchange'")) {
          return { rows: [{ base_url: 'mail.example.com', username: 'me@corp', secret_enc: encryptSecret('pw') }] };
        }
        return { rows: [] };
      }),
    };
  }

  function service(pg: any) {
    return new CalendarService(pg as any, {} as any, {} as any, {} as any);
  }

  it('Exchange не ответил → он назван, личные события на месте', async () => {
    jest.spyOn(YandexCalDavConnector.prototype, 'listEvents')
      .mockResolvedValue([{ at: soon(), title: 'личная встреча', source: 'yandex' }] as any);
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockRejectedValue(new Error('HTTP 401'));

    const svc = service(pgWithBoth());
    const err = await svc.listEvents('u1', new Date(), new Date(Date.now() + 864e5))
      .then(() => null, (e) => e);

    expect(err).toBeInstanceOf(CalendarSourcesUnavailable);
    expect(err.sources).toEqual(['Рабочий Outlook']);
    // ⚠️ Главное: то, что дошло, не теряется — полный отказ был бы не лучше пустоты.
    expect(err.partial.map((e: any) => e.title)).toEqual(['личная встреча']);
  });

  it('оба источника ответили → не бросает, события объединены', async () => {
    jest.spyOn(YandexCalDavConnector.prototype, 'listEvents')
      .mockResolvedValue([{ at: soon(), title: 'личная встреча', source: 'yandex' }] as any);
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockResolvedValue([{ at: soon(), title: 'планёрка', source: 'outlook' }] as any);

    const svc = service(pgWithBoth());
    const events = await svc.listEvents('u1', new Date(), new Date(Date.now() + 864e5));
    expect(events.map((e) => e.title).sort()).toEqual(['личная встреча', 'планёрка']);
  });

  it('упал личный календарь → назван он, рабочие события на месте', async () => {
    jest.spyOn(YandexCalDavConnector.prototype, 'listEvents')
      .mockRejectedValue(new Error('timeout'));
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockResolvedValue([{ at: soon(), title: 'планёрка', source: 'outlook' }] as any);

    const svc = service(pgWithBoth());
    const err = await svc.listEvents('u1', new Date(), new Date(Date.now() + 864e5))
      .then(() => null, (e) => e);

    expect(err.sources).toEqual(['Личный календарь']);
    expect(err.partial.map((e: any) => e.title)).toEqual(['планёрка']);
  });

  it('упали оба → названы оба', async () => {
    jest.spyOn(YandexCalDavConnector.prototype, 'listEvents').mockRejectedValue(new Error('timeout'));
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents').mockRejectedValue(new Error('HTTP 401'));

    const svc = service(pgWithBoth());
    const err = await svc.listEvents('u1', new Date(), new Date(Date.now() + 864e5))
      .then(() => null, (e) => e);

    expect(err.sources).toEqual(['Личный календарь', 'Рабочий Outlook']);
    expect(err.partial).toEqual([]);
  });

  // Поиск конфликтов и выгрузка за период — best-effort по замыслу: человек просит
  // «не наложится ли», и упавший Outlook не должен превращаться в отказ всей операции.
  it('findConflicts остаётся best-effort: упавший источник не роняет проверку', async () => {
    jest.spyOn(YandexCalDavConnector.prototype, 'listEvents').mockRejectedValue(new Error('timeout'));
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents').mockResolvedValue([] as any);

    const svc = service(pgWithBoth());
    await expect(svc.findConflicts('u1', { title: 'новое', datetime: '2027-01-05T10:00:00' } as any))
      .resolves.toEqual([]);
  });
});

/**
 * Нижний слой того же дефекта: коннектор EWS глушил ЛЮБОЙ сбой (`catch { return [] }`)
 * и даже не писал в журнал. Протухший доменный пароль выглядел как «встреч нет».
 */
describe('ExchangeEwsConnector: сбой — это сбой, а не пустой календарь', () => {
  afterEach(() => jest.restoreAllMocks());

  it('запрос к EWS упал → listEvents бросает, а не возвращает []', async () => {
    const c = new ExchangeEwsConnector();
    jest.spyOn(c as any, 'post').mockRejectedValue(new Error('curl: (22) HTTP 401'));
    await expect(c.listEvents({ server: 'mail.example.com', username: 'u@corp', password: 'p' }, new Date(), new Date()))
      .rejects.toThrow(/401/);
  });
});
