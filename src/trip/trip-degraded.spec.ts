import { TripService } from './trip.service';
import { NotConnected, SourceUnavailable } from '../talerid/talerid-calendar.connector';

/**
 * ⚠️ Дефект владельца 11.10.2026: «в десктопе событие есть, телефон его не видит».
 *
 * Причина была не в синхронизации: TalerID отвечал 429, коннектор ловил ошибку и возвращал
 * пустой список, лаунчер рисовал пустой день. Недоступный источник и отсутствие событий
 * выглядели для человека ОДИНАКОВО — и он сделал единственный возможный вывод, что события
 * нет. Молчаливая деградация тут хуже ошибки: ошибку видно, пустоту — нет.
 */
describe('TripService: недоступный источник называется, а не превращается в пустоту', () => {
  const ok = <T>(v: T) => jest.fn(async () => v);

  function makeSvc(taleridEvents: () => Promise<any[]>) {
    // Время — от «сейчас»: событие без end считается закончившимся через час,
    // и зашитая дата (было 2026-10-12T08:15+05:00) роняла тест в тот же день.
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const calendar = {
      listTasks: ok([]),
      listEvents: ok([{ at: soon, title: 'занятие Савы', conflict: false }]),
      listPendingProposals: ok([]),
    };
    // Порядок зависимостей: pg, calendar, taleridCalendar, linkeonTasks.
    const svc: any = new TripService(
      { query: jest.fn(async () => ({ rows: [] })) } as any,
      calendar as any,
      { listEvents: jest.fn(taleridEvents), listTasks: ok([]) } as any,
      { list: ok([]) } as any,
    );
    return { svc, calendar };
  }

  it('TalerID не ответил → источник назван, остальные данные на месте', async () => {
    const { svc } = makeSvc(async () => { throw new SourceUnavailable('TalerID', new Error('429')); });
    const state = await svc.getState('u1');
    expect(state.degraded).toContain('TalerID');
    // ⚠️ Главное: то, что ДОШЛО, человек всё равно видит. Полный отказ был бы не лучше пустоты.
    expect(JSON.stringify(state)).toContain('занятие Савы');
  });

  it('TalerID просто не подключён → это не сбой, поля нет', async () => {
    const { svc } = makeSvc(async () => []);
    const state = await svc.getState('u1');
    expect(state.degraded).toBeUndefined();
  });

  it('все источники ответили → поля нет', async () => {
    const { svc } = makeSvc(async () => [{ at: '2026-10-12T10:00:00+05:00', title: 'из TalerID', conflict: false }]);
    const state = await svc.getState('u1');
    expect(state.degraded).toBeUndefined();
  });

  it('NotConnected и SourceUnavailable — разные вещи', () => {
    expect(new NotConnected()).toBeInstanceOf(Error);
    expect(new SourceUnavailable('TalerID', new Error('429')).source).toBe('TalerID');
    expect(new NotConnected() instanceof SourceUnavailable).toBe(false);
  });
});

/**
 * ⚠️ Дыра в этом же заслоне, найденная 28.12.2026 по жалобе владельца «в пикселе нет
 * расписания из Outlook и нет никакой ошибки» (пропущено два совещания).
 *
 * Календарь был единственным из пяти источников, который не умел падать: он глушил свои
 * подысточники внутри себя, обещание всегда «исполнено», и `pick` не имел шанса назвать
 * упавшего. Теперь `CalendarService` бросает `CalendarSourcesUnavailable` с ИМЕНАМИ
 * подысточников и тем, что успело дойти.
 */
describe('TripService: упавший календарь назван поимённо', () => {
  const ok = <T>(v: T) => jest.fn(async () => v);

  function makeSvc(calendarEvents: () => Promise<any[]>) {
    const svc: any = new TripService(
      { query: jest.fn(async () => ({ rows: [] })) } as any,
      { listTasks: ok([]), listEvents: jest.fn(calendarEvents), listPendingProposals: ok([]) } as any,
      { listEvents: ok([]), listTasks: ok([]) } as any,
      { list: ok([]) } as any,
    );
    return svc;
  }

  it('Outlook лёг → назван именно он, а не «Календарь»; дошедшее видно', async () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const svc = makeSvc(async () => {
      const { CalendarSourcesUnavailable } = require('../calendar/calendar.service');
      throw new CalendarSourcesUnavailable(
        [{ kind: 'exchange', name: 'Рабочий Outlook', trouble: 'auth', action: 'signin' }],
        [{ at: soon, title: 'занятие Савы', source: 'yandex' }],
        new Error('HTTP 401'),
      );
    });
    const state = await svc.getState('u1');
    // Человек должен прочитать, ЧТО чинить: «Календарь» ему ничего не говорит.
    expect(state.degraded).toContain('Рабочий Outlook');
    expect(state.degraded).not.toContain('Календарь');
    expect(JSON.stringify(state)).toContain('занятие Савы');
  });

  it('упали оба календаря → названы оба', async () => {
    const svc = makeSvc(async () => {
      const { CalendarSourcesUnavailable } = require('../calendar/calendar.service');
      throw new CalendarSourcesUnavailable(
        [
          { kind: 'caldav', name: 'Личный календарь', trouble: 'unreachable', action: 'none' },
          { kind: 'exchange', name: 'Рабочий Outlook', trouble: 'unreachable', action: 'none' },
        ],
        [],
        new Error('timeout'),
      );
    });
    const state = await svc.getState('u1');
    expect(state.degraded).toEqual(expect.arrayContaining(['Личный календарь', 'Рабочий Outlook']));
  });
  it('к имени приложено, ЧТО случилось и что делать человеку', async () => {
    const svc = makeSvc(async () => {
      const { CalendarSourcesUnavailable } = require('../calendar/calendar.service');
      throw new CalendarSourcesUnavailable(
        [{ kind: 'exchange', name: 'Рабочий Outlook', trouble: 'auth', action: 'signin' }],
        [],
        new Error('EWS ответил 401'),
      );
    });
    const state = await svc.getState('u1');
    // Имя — для старого лаунчера, подробность — для нового экрана починки.
    expect(state.degraded).toContain('Рабочий Outlook');
    expect(state.degradedDetails).toEqual([
      { kind: 'exchange', name: 'Рабочий Outlook', trouble: 'auth', action: 'signin' },
    ]);
  });

  it('источник вне календаря тоже описан — и БЕЗ ложного задания', async () => {
    const svc = makeSvc(async () => { throw new Error('что-то своё'); });
    const state = await svc.getState('u1');
    const own = (state.degradedDetails || []).find((d: any) => d.name === 'Календарь');
    expect(own).toBeTruthy();
    expect(own.action).toBe('none');
  });

  it('всё получено → подробностей нет вовсе, поле отсутствует', async () => {
    const svc = makeSvc(async () => []);
    const state = await svc.getState('u1');
    expect(state.degraded).toBeUndefined();
    expect(state.degradedDetails).toBeUndefined();
  });
});
