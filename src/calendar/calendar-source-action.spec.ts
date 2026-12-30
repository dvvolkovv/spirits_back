import { CalendarService, CalendarSourcesUnavailable } from './calendar.service';
import { YandexCalDavConnector } from './caldav';
import { ExchangeEwsConnector, ExchangeRequestFailed } from './exchange';
import { encryptSecret } from './crypto';

/**
 * ⚠️ Вторая половина дефекта 28.12.2026. Первая («источник молчит») закрыта: упавший
 * подысточник называется поимённо. Владелец 30.12.2026 на это: «не просто указание на
 * проблему, но и на действия, которые я могу сделать, чтобы эту проблему решить».
 *
 * Имя источника — это ещё не действие. «Рабочий Outlook» не говорит, идти ли вводить
 * пароль заново или просто ждать. Поэтому к имени прилагается ЧТО случилось (`trouble`)
 * и ЧТО с этим делать человеку (`action`).
 *
 * Правило, которое здесь пинится: **действие предлагается только там, где оно
 * человеческое.** Наш собственный лимит или чужая недоступность — не его работа, и
 * просить его «войти заново» в таком случае значит дать ложное задание. Такой источник
 * честно получает `action: 'none'`.
 */
describe('CalendarService: упавший источник говорит, что с ним делать', () => {
  const KEY = '0123456789abcdef0123456789abcdef';
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = KEY; });
  afterEach(() => jest.restoreAllMocks());

  function pgWithExchange() {
    return {
      query: jest.fn(async (sql: string) => {
        const s = String(sql);
        if (s.includes('SELECT state FROM user_id')) return { rows: [{ state: 'active' }] };
        if (s.includes("provider='exchange'")) {
          return { rows: [{ base_url: 'mail.example.com', username: 'me@corp', secret_enc: encryptSecret('pw') }] };
        }
        return { rows: [] };
      }),
    };
  }

  const svc = (pg: any) => new CalendarService(pg as any, {} as any, {} as any, {} as any);
  const fail = (pg: any) => svc(pg).listEvents('u1', new Date(), new Date(Date.now() + 864e5))
    .then(() => null, (e) => e as CalendarSourcesUnavailable);

  it('Exchange не принял пароль (401) → «войти заново», это чинит человек', async () => {
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockRejectedValue(new ExchangeRequestFailed(401, 'EWS ответил 401'));

    const err = await fail(pgWithExchange());

    expect(err).toBeInstanceOf(CalendarSourcesUnavailable);
    expect(err!.details).toEqual([
      { kind: 'exchange', name: 'Рабочий Outlook', trouble: 'auth', action: 'signin' },
    ]);
  });

  it('Exchange недоступен (сеть, без ответа) → ждать, человеку делать нечего', async () => {
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockRejectedValue(new ExchangeRequestFailed(null, 'сервер не ответил за 15 с'));

    const err = await fail(pgWithExchange());

    expect(err!.details).toEqual([
      { kind: 'exchange', name: 'Рабочий Outlook', trouble: 'unreachable', action: 'none' },
    ]);
  });

  it('причина непонятна → «unknown», и ЛОЖНОГО задания человеку не выдаётся', async () => {
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockRejectedValue(new Error('что-то пошло не так'));

    const err = await fail(pgWithExchange());

    expect(err!.details[0].trouble).toBe('unknown');
    expect(err!.details[0].action).toBe('none');
  });

  it('403 — тоже про доступ: пароль приняли, прав нет → «войти заново»', async () => {
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockRejectedValue(new ExchangeRequestFailed(403, 'EWS ответил 403'));

    const err = await fail(pgWithExchange());

    expect(err!.details[0].trouble).toBe('auth');
    expect(err!.details[0].action).toBe('signin');
  });

  it('личный календарь не принял пароль приложения → тоже «войти заново», но СВОЙ источник', async () => {
    const pg = {
      query: jest.fn(async (sql: string) => {
        const s = String(sql);
        if (s.includes('SELECT state FROM user_id')) return { rows: [{ state: 'active' }] };
        if (s.includes("provider='yandex'")) {
          return { rows: [{ base_url: 'https://caldav.yandex.ru/', username: 'me@yandex.ru', secret_enc: encryptSecret('pw'), collection_url: null, todo_collection_url: null }] };
        }
        return { rows: [] };
      }),
    };
    const e: any = new Error('CalDAV 401'); e.status = 401;
    jest.spyOn(YandexCalDavConnector.prototype, 'listEvents').mockRejectedValue(e);

    const err = await fail(pg);

    expect(err!.details).toEqual([
      { kind: 'caldav', name: 'Личный календарь', trouble: 'auth', action: 'signin' },
    ]);
  });

  it('`sources` остаётся именами — старый лаунчер не должен ослепнуть', async () => {
    jest.spyOn(ExchangeEwsConnector.prototype, 'listEvents')
      .mockRejectedValue(new ExchangeRequestFailed(401, 'EWS ответил 401'));

    const err = await fail(pgWithExchange());

    expect(err!.sources).toEqual(['Рабочий Outlook']);
  });
  /**
   * ⚠️ Экран починки не имеет права требовать ввести заново то, что мы и так знаем.
   * Человеку, у которого истёк пароль, нужно напечатать ОДИН пароль, а не вспоминать
   * адрес корпоративного сервера. Поэтому статус отдаёт и сервер, и логин.
   */
  it('статус отдаёт адрес сервера — чтобы человеку осталось ввести только пароль', async () => {
    const pg = {
      query: jest.fn(async (sql: string) => {
        const s = String(sql);
        if (s.includes('SELECT state FROM user_id')) return { rows: [{ state: 'active' }] };
        if (s.includes("provider='exchange'")) {
          return { rows: [{ username: 'dmitryt@onprem', enabled: true, base_url: 'mail.example.com' }] };
        }
        return { rows: [] };
      }),
    };
    const st: any = await svc(pg).getStatus('u1');
    expect(st.exchange).toEqual({ connected: true, username: 'dmitryt@onprem', server: 'mail.example.com' });
  });
});
