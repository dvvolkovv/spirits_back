import { encryptSecret, decryptSecret, hasSecretKey } from './crypto';
import { overlaps, CalendarService } from './calendar.service';
import { YandexCalDavConnector } from './caldav';

// Task 9: гейтящие методы (creds/connect/reconnect/listEvents/createEvent/
// deleteEvent/...) начинаются с `SELECT state FROM user_id`. Старые моки
// отвечали { rows: [] } на всё, что теперь означало бы «аккаунт удалён».
// Helper ниже отвечает active на state-запрос и пустой результат на всё прочее.
// Второй (необязательный) параметр в сигнатуре мока — write-scoping тесты
// читают call[1] (параметры WHERE), и broad tsc обязан видеть кортеж из двух
// элементов; поведение мока не меняется.
const activeRowsPg = () => ({
  query: jest.fn(async (sql: string, _params?: unknown[]) => (String(sql).includes('SELECT state FROM user_id')
    ? { rows: [{ state: 'active' }] }
    : { rows: [] })),
});

describe('connect() app-password hygiene', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });
  afterEach(() => jest.restoreAllMocks());
  // Regression: Яндекс показывает пароль приложения группами через пробелы; введённый как есть,
  // он уходил в Basic-auth с пробелами → 401 на «правильном» пароле. connect() должен вырезать ВСЕ пробелы.
  it('strips whitespace from the app-password and trims the username', async () => {
    const pg = activeRowsPg();
    const service = new CalendarService(pg as any, {} as any, {} as any, {} as any);
    const testSpy = jest.spyOn(YandexCalDavConnector.prototype, 'test').mockResolvedValue(true);
    jest.spyOn(YandexCalDavConnector.prototype, 'discoverCollection').mockResolvedValue('https://cal.example/');
    jest.spyOn(YandexCalDavConnector.prototype, 'discoverTaskCollection').mockResolvedValue(null);
    const res = await service.connect('userA', 'yandex', '  me@yandex.ru ', 'abcd efgh ijkl mnop');
    expect(res.ok).toBe(true);
    expect(testSpy).toHaveBeenCalledWith(expect.objectContaining({ username: 'me@yandex.ru', appPassword: 'abcdefghijklmnop' }));
  });
});

describe('secret crypto', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });
  it('round-trips a secret and does not store plaintext', () => {
    const enc = encryptSecret('my-app-password');
    expect(enc).not.toContain('my-app-password');
    expect(decryptSecret(enc)).toBe('my-app-password');
  });
});

// Правило «ключ не короче 32 знаков» — одно на всех: по нему шифрует crypto.ts, его же заранее
// спрашивают вызывающие (YouTube роликов — до одноразового кода Google и до обновления токена).
describe('hasSecretKey', () => {
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.CALENDAR_SECRET_KEY; });
  afterEach(() => {
    if (saved === undefined) delete process.env.CALENDAR_SECRET_KEY;
    else process.env.CALENDAR_SECRET_KEY = saved;
  });

  it('ключ не короче 32 знаков — есть; короче, пустой или не задан — нет', () => {
    process.env.CALENDAR_SECRET_KEY = 'k'.repeat(32);
    expect(hasSecretKey()).toBe(true);
    process.env.CALENDAR_SECRET_KEY = 'k'.repeat(64);
    expect(hasSecretKey()).toBe(true);
    process.env.CALENDAR_SECRET_KEY = 'k'.repeat(31);
    expect(hasSecretKey()).toBe(false);
    process.env.CALENDAR_SECRET_KEY = '';
    expect(hasSecretKey()).toBe(false);
    delete process.env.CALENDAR_SECRET_KEY;
    expect(hasSecretKey()).toBe(false);
  });

  it('шифрование — по тому же правилу и с прежней ошибкой: где hasSecretKey «нет», encrypt и decrypt бросают', () => {
    process.env.CALENDAR_SECRET_KEY = 'k'.repeat(32);
    const enc = encryptSecret('app-pass');
    process.env.CALENDAR_SECRET_KEY = 'k'.repeat(31);
    expect(hasSecretKey()).toBe(false);
    expect(() => encryptSecret('app-pass')).toThrow('CALENDAR_SECRET_KEY must be >= 32 chars');
    expect(() => decryptSecret(enc)).toThrow('CALENDAR_SECRET_KEY must be >= 32 chars');
    process.env.CALENDAR_SECRET_KEY = 'k'.repeat(32);
    expect(hasSecretKey()).toBe(true);
    expect(decryptSecret(enc)).toBe('app-pass');
  });
});

describe('overlaps', () => {
  const ev = (at: string, min = 60) => ({ at, end: new Date(new Date(at).getTime() + min * 60000).toISOString(), title: 't', source: 's' });
  it('true when proposed slot intersects an existing event', () => {
    expect(overlaps({ title: 'p', datetime: '2026-07-20T15:00:00' }, ev('2026-07-20T10:00:00Z'), 60)).toBe(true); // 15:00 YEKT == 10:00Z
  });
  it('false when clearly apart', () => {
    expect(overlaps({ title: 'p', datetime: '2026-07-20T20:00:00' }, ev('2026-07-20T10:00:00Z'), 60)).toBe(false);
  });
});

// Security regression (owner requirement): an agent must NEVER write to one user's calendar
// on behalf of another user. createEvent(userId) must resolve creds ONLY via that same userId's
// own row in calendar_connections — never a hardcoded id, never another user's connection.
describe('CalendarService.createEvent — write-scoping (no cross-user writes)', () => {
  it('is scoped to the passed userId and fails closed when that user has no connection', async () => {
    const pg = activeRowsPg();
    const talerIdStore = { getConnection: jest.fn().mockResolvedValue(null) };
    const talerIdConnector = { listEvents: jest.fn(), createEvent: jest.fn() };
    const service = new CalendarService(pg as any, talerIdStore as any, talerIdConnector as any, {} as any);

    const result = await service.createEvent('userB', { title: 'x', datetime: '2026-07-20T15:00:00' });

    // No connection for userB -> fail closed, no write attempted.
    expect(result).toEqual({ ok: false, error: 'Календарь не подключён' });
    // The lookup queried calendar_connections scoped to userB's own id — matches creds()'s
    // `SELECT ... FROM calendar_connections WHERE user_id=$1 AND enabled=true LIMIT 1`, [userId].
    expect(pg.query).toHaveBeenCalledWith(expect.stringContaining('calendar_connections'), ['userB']);
  });

  it("never reaches another user's (the owner's) connection while creating an event for userB", async () => {
    const pg = activeRowsPg();
    const talerIdStore = { getConnection: jest.fn().mockResolvedValue(null) };
    const talerIdConnector = { listEvents: jest.fn(), createEvent: jest.fn() };
    const service = new CalendarService(pg as any, talerIdStore as any, talerIdConnector as any, {} as any);

    await service.createEvent('userB', { title: 'x', datetime: '2026-07-20T15:00:00' });

    // '79656445804' stands in for the owner's account (see CLAUDE.md test accounts). The only
    // WHERE-clause param used anywhere during this call must be the caller's own id ('userB') —
    // proving userB's write can never touch the owner's (or anyone else's) row.
    expect(pg.query).not.toHaveBeenCalledWith(expect.anything(), ['79656445804']);
    for (const call of pg.query.mock.calls) {
      expect(call[1]).toEqual(['userB']);
    }
  });
});

// Same write-scoping guarantee for the task (VTODO) surface added in Task 2 — setTaskDone must
// never touch another user's connection either.
describe('CalendarService.setTaskDone — write-scoping (no cross-user writes)', () => {
  it('is scoped to the passed userId and fails closed when that user has no connection', async () => {
    const pg = activeRowsPg();
    const talerIdStore = { getConnection: jest.fn().mockResolvedValue(null) };
    const talerIdConnector = { listEvents: jest.fn(), createEvent: jest.fn() };
    const service = new CalendarService(pg as any, talerIdStore as any, talerIdConnector as any, {} as any);

    const result = await service.setTaskDone('userB', 'uid', true);

    // No connection for userB -> fail closed, no write attempted.
    expect(result).toEqual({ ok: false, error: 'Задачи недоступны' });
    // The lookup queried calendar_connections scoped to userB's own id — matches creds()'s
    // `SELECT ... FROM calendar_connections WHERE user_id=$1 AND enabled=true LIMIT 1`, [userId].
    expect(pg.query).toHaveBeenCalledWith(expect.stringContaining('calendar_connections'), ['userB']);
  });

  it("never reaches another user's (the owner's) connection while setting a task done for userB", async () => {
    const pg = activeRowsPg();
    const talerIdStore = { getConnection: jest.fn().mockResolvedValue(null) };
    const talerIdConnector = { listEvents: jest.fn(), createEvent: jest.fn() };
    const service = new CalendarService(pg as any, talerIdStore as any, talerIdConnector as any, {} as any);

    await service.setTaskDone('userB', 'uid', true);

    // '79656445804' stands in for the owner's account (see CLAUDE.md test accounts). The only
    // WHERE-clause param used anywhere during this call must be the caller's own id ('userB') —
    // proving userB's write can never touch the owner's (or anyone else's) row.
    expect(pg.query).not.toHaveBeenCalledWith(expect.anything(), ['79656445804']);
    for (const call of pg.query.mock.calls) {
      expect(call[1]).toEqual(['userB']);
    }
  });
});

describe('createTaskFromProposal — task proposals route to the cloud task home (regression: were created as events)', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });
  const mk = () => {
    const create = jest.fn().mockResolvedValue({ uid: 'u1' });
    const linkeonTasks = { create };
    const service = new CalendarService(
      activeRowsPg() as any,
      {} as any, {} as any, linkeonTasks as any,
    );
    return { service, create };
  };
  it('recurring task → ONE linkeon_tasks row with recurrence + TZ anchor (not N events)', async () => {
    const { service, create } = mk();
    const ok = await service.createTaskFromProposal('u', {
      title: 'Уход утро', datetime: '2026-08-30T07:30:00',
      recurrence: { freq: 'daily', until: '2026-11-24' } as any,
    });
    expect(ok).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(1);
    const arg = create.mock.calls[0][1];
    expect(arg.title).toBe('Уход утро');
    expect(arg.recurrence).toEqual({ freq: 'daily', until: '2026-11-24' });
    expect(arg.due).toBe('2026-08-30T07:30:00+05:00');
  });
  it('dates set → one task per date', async () => {
    const { service, create } = mk();
    const ok = await service.createTaskFromProposal('u', { title: 'x', dates: ['2026-09-01T09:00:00', '2026-09-03T09:00:00'] });
    expect(ok).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('plain task with time → single row, due set, no recurrence', async () => {
    const { service, create } = mk();
    await service.createTaskFromProposal('u', { title: 'позвонить', datetime: '2026-09-01T15:00:00' });
    const arg = create.mock.calls[0][1];
    expect(arg.due).toBe('2026-09-01T15:00:00+05:00');
    expect(arg.recurrence).toBeUndefined();
  });
  it('empty title → false, no create', async () => {
    const { service, create } = mk();
    expect(await service.createTaskFromProposal('u', { title: '  ' } as any)).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('createTaskRouted — TalerID-connected users write tasks to TalerID (owner: TalerID is default)', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });
  it('recurring task → talerIdConnector.createTask with recurrence + idempotencyKey; NOT linkeon_tasks', async () => {
    const createTask = jest.fn().mockResolvedValue({ ok: true, uid: 't1' });
    const linkeonCreate = jest.fn();
    const svc = new CalendarService(
      activeRowsPg() as any,
      { getConnection: jest.fn().mockResolvedValue({ status: 'connected' }) } as any,
      { createTask } as any,
      { create: linkeonCreate } as any,
    );
    const ok = await svc.createTaskFromProposal('u', {
      title: 'Уход утро', datetime: '2026-08-30T07:30:00',
      recurrence: { freq: 'daily', until: '2026-11-24' } as any,
    });
    expect(ok).toHaveLength(1);
    expect(createTask).toHaveBeenCalledTimes(1);
    const arg = createTask.mock.calls[0][1];
    expect(arg.due).toBe('2026-08-30T07:30:00+05:00');
    expect(arg.recurrence).toEqual({ freq: 'daily', until: '2026-11-24' });
    expect(typeof arg.idempotencyKey).toBe('string');
    expect(linkeonCreate).not.toHaveBeenCalled();
  });
  it('TalerID createTask fails → createTaskFromProposal returns null (proposal reverts)', async () => {
    const svc = new CalendarService(
      activeRowsPg() as any,
      { getConnection: jest.fn().mockResolvedValue({ status: 'connected' }) } as any,
      { createTask: jest.fn().mockResolvedValue({ ok: false }) } as any,
      { create: jest.fn() } as any,
    );
    expect(await svc.createTaskFromProposal('u', { title: 'x', datetime: '2026-09-01T09:00:00' })).toBeNull();
  });
});

describe('renameTasksByTitle — TalerID rename (dedupe routine occurrences by uid)', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });
  it('renames each unique uid once (routine returns multiple occurrences, one uid)', async () => {
    const listTasks = jest.fn().mockResolvedValue([
      { uid: 'lk-a', title: 'Уход утро' },
      { uid: 'lk-a', title: 'Уход утро' },
      { uid: 'lk-b', title: 'Другое' },
    ]);
    const updateTask = jest.fn().mockResolvedValue({ ok: true });
    const svc = new CalendarService(
      activeRowsPg() as any,
      { getConnection: jest.fn().mockResolvedValue({ status: 'connected' }) } as any,
      { listTasks, updateTask } as any,
      { create: jest.fn() } as any,
    );
    const n = await svc.renameTasksByTitle('u', 'Уход утро', 'Уход за лицом утром');
    expect(n).toBe(1);
    expect(updateTask).toHaveBeenCalledTimes(1);
    expect(updateTask).toHaveBeenCalledWith('u', 'lk-a', { title: 'Уход за лицом утром' });
  });
  it('empty from/to → 0, no update', async () => {
    const updateTask = jest.fn();
    const svc = new CalendarService(
      { query: jest.fn() } as any,
      { getConnection: jest.fn().mockResolvedValue({ status: 'connected' }) } as any,
      { listTasks: jest.fn(), updateTask } as any,
      {} as any,
    );
    expect(await svc.renameTasksByTitle('u', '', 'x')).toBe(0);
    expect(updateTask).not.toHaveBeenCalled();
  });
});

// Task 9 (account deletion): удалённый аккаунт не должен управлять календарём.
// Любой вызов, который способен уйти во внешний коннектор (CalDAV/Exchange/
// TalerID), обязан начинаться со строгой проверки state='active' одним
// SELECT state FROM user_id — без кэшей. Остановку подключения выполняет
// deletion-адаптер через disconnect/disconnectExchange (они НЕ гейтятся).
describe('CalendarService — забор на удалённом аккаунте (Task 9)', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });

  const inactivePg = (state: string) => ({
    query: jest.fn(async (sql: string) => {
      const s = String(sql);
      if (s.includes('SELECT state FROM user_id')) return { rows: [{ state }] };
      // Сохранённое подключение существует: без забора reconnect пошёл бы
      // проверять пароль во внешний CalDAV.
      if (s.includes('FROM calendar_connections') && s.includes('secret_enc IS NOT NULL')) {
        return {
          rows: [{
            provider: 'yandex',
            base_url: 'https://caldav.yandex.ru',
            username: 'me',
            secret_enc: encryptSecret('app-pass'),
          }],
        };
      }
      return { rows: [] };
    }),
  });

  function makeService(state: string) {
    const pg = inactivePg(state);
    const talerIdStore = { getConnection: jest.fn().mockResolvedValue({ status: 'connected' }) };
    const talerIdConnector = {
      listEvents: jest.fn().mockResolvedValue([]),
      createEvent: jest.fn(),
      deleteEvent: jest.fn(),
    };
    const service = new CalendarService(pg as any, talerIdStore as any, talerIdConnector as any, {} as any);
    (service as any).connector = {
      test: jest.fn().mockResolvedValue(true),
      discoverCollection: jest.fn().mockResolvedValue('https://cal.example/'),
      discoverTaskCollection: jest.fn().mockResolvedValue(null),
      listEvents: jest.fn().mockResolvedValue([]),
      createEvent: jest.fn(),
      deleteEvent: jest.fn(),
    };
    (service as any).exchange = { test: jest.fn().mockResolvedValue(true), listEvents: jest.fn().mockResolvedValue([]) };
    return { service, pg, talerIdStore, talerIdConnector };
  }

  it('deleted: reconnect не трогает connector и не возвращает ok', async () => {
    const { service, talerIdStore } = makeService('deleted');
    const res = await service.reconnect('u-deleted');
    expect(res.ok).toBe(false);
    expect((service as any).connector.test).not.toHaveBeenCalled();
    expect(talerIdStore.getConnection).not.toHaveBeenCalled();
  });

  it('deleted: connect не проверяет креды во внешнем CalDAV', async () => {
    const { service } = makeService('deleted');
    const res = await service.connect('u-deleted', 'yandex', 'me', 'app-pass');
    expect(res.ok).toBe(false);
    expect((service as any).connector.test).not.toHaveBeenCalled();
  });

  it('deleted: createEvent не уходит ни в TalerID, ни в CalDAV', async () => {
    const { service, talerIdStore, talerIdConnector } = makeService('deleted');
    const res = await service.createEvent('u-deleted', { title: 'x', datetime: '2026-11-11T10:00:00' });
    expect(res.ok).toBe(false);
    expect(talerIdStore.getConnection).not.toHaveBeenCalled();
    expect(talerIdConnector.createEvent).not.toHaveBeenCalled();
    expect((service as any).connector.createEvent).not.toHaveBeenCalled();
  });

  it('deleted: deleteEvent (включая source=talerid) не удаляет внешнее событие', async () => {
    const { service, talerIdConnector } = makeService('deleted');
    const res = await service.deleteEvent('u-deleted', 'uid-1', 'talerid');
    expect(res.ok).toBe(false);
    expect(talerIdConnector.deleteEvent).not.toHaveBeenCalled();
    expect((service as any).connector.deleteEvent).not.toHaveBeenCalled();
  });

  it('deleted: listEvents возвращает [] и не читает внешние источники', async () => {
    const { service, talerIdConnector } = makeService('deleted');
    const events = await service.listEvents('u-deleted', new Date(), new Date(Date.now() + 864e5));
    expect(events).toEqual([]);
    expect((service as any).connector.listEvents).not.toHaveBeenCalled();
    expect((service as any).exchange.listEvents).not.toHaveBeenCalled();
    expect(talerIdConnector.listEvents).not.toHaveBeenCalled();
  });

  it('active: поведение прежнее — reconnect проверяет сохранённый пароль, listEvents читает источники', async () => {
    const { service } = makeService('active');
    const res = await service.reconnect('u-active');
    expect(res.ok).toBe(true);
    expect((service as any).connector.test).toHaveBeenCalledTimes(1);
    const events = await service.listEvents('u-active', new Date(), new Date(Date.now() + 864e5));
    expect(events).toEqual([]);
  });
});

// Review I-1 (account deletion): CalendarController.connect пропускает
// body.provider без валидации. Отравленная строка calendar_connections
// (provider с пробелом/длиной >128) ломает sanitizer deletion-discovery, и
// planner.collect падает ЦЕЛИКОМ — аккаунт никогда не удаляется. Первый слой
// защиты: whitelist в connect (фактически поддержан только yandex — baseUrl
// захардкожен), невалидный provider → существующая ошибка подключения, БЕЗ
// внешней проверки и БЕЗ записи строки.
describe('CalendarService.connect — whitelist provider (review I-1)', () => {
  beforeAll(() => { process.env.CALENDAR_SECRET_KEY = '0123456789abcdef0123456789abcdef'; });

  const makeSvc = () => {
    const pg = activeRowsPg();
    const service = new CalendarService(pg as any, {} as any, {} as any, {} as any);
    (service as any).connector = {
      test: jest.fn().mockResolvedValue(true),
      discoverCollection: jest.fn().mockResolvedValue('https://cal.example/'),
      discoverTaskCollection: jest.fn().mockResolvedValue(null),
    };
    return { service, pg };
  };

  it.each([
    ['Yandex 360'],
    ['yandex '],
    ['x'.repeat(200)],
    [''],
  ])('provider %j отклоняется без записи и внешнего вызова', async (provider) => {
    const { service, pg } = makeSvc();
    const res = await service.connect('u1', provider, 'me', 'app-pass');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Не удалось подключиться — проверь логин и пароль приложения');
    expect((service as any).connector.test).not.toHaveBeenCalled();
    for (const call of pg.query.mock.calls) {
      expect(String(call[0])).not.toContain('INSERT INTO calendar_connections');
    }
  });

  it('yandex по-прежнему подключается', async () => {
    const { service, pg } = makeSvc();
    const res = await service.connect('u1', 'yandex', 'me', 'app-pass');
    expect(res.ok).toBe(true);
    expect(pg.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO calendar_connections'), expect.anything());
  });
});

describe('getStatus: Taler ID — тоже подключённый календарь', () => {
  const make = (conn: any) => new CalendarService(
    activeRowsPg() as any, { getConnection: jest.fn(async () => conn) } as any, {} as any, {} as any,
  );
  it('отдельным полем: connected — по-прежнему про Яндекс', async () => {
    expect(await make({ status: 'connected' }).getStatus('u1')).toMatchObject({ connected: false, talerid: { connected: true } });
    expect(await make(null).getStatus('u1')).toMatchObject({ connected: false, talerid: { connected: false } });
    expect(await make({ status: 'error' }).getStatus('u1')).toMatchObject({ talerid: { connected: false } });
  });
});
